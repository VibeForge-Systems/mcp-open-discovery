'use strict';

/**
 * A plugin package: reading the zip, working out its mcpod-dist-v2 hash, writing a signed copy.
 *
 * The path and tree rules are those of src/plugins/integrity/dist-hash-v2.ts, written out again because
 * this folder has to work on its own, on a machine without the server. testing/test_sign_plugin_tool.js
 * holds them to the shared vectors in testing/fixtures/dist-hash-v2-vectors.json, as it does every other
 * implementation.
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { quote, refuse } = require('./refusal.cjs');

const MANIFEST = 'mcp-plugin.json';
const DIST_HASH_PATTERN = /^mcpod-dist-v2:[0-9a-f]{64}$/;
const MAX_SIGNATURES = 16;
/** Far above any plugin. It stops a small zip from filling the memory of the machine that holds the key. */
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

const badPath = (code, where, why) => refuse(`${code}: ${quote(where)} ${why}`, code);

function checkPath(value) {
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '') badPath('PATH_EMPTY_SEGMENT', value, 'has an empty path segment');
    if (!/^[A-Za-z0-9._@+-]+$/.test(segment)) {
      badPath('PATH_CHARSET', value, 'has a character outside [A-Za-z0-9._@+-]');
    }
    if (segment.startsWith('.')) badPath('PATH_DOT_SEGMENT', value, 'has a segment starting with "."');
    if (segment.endsWith('.')) badPath('PATH_TRAILING_DOT', value, 'has a segment ending with "."');
    if (segment.length > 255) badPath('PATH_TOO_LONG', value, 'has a segment over 255 bytes');
  }
  if (segments.length > 32) badPath('PATH_TOO_DEEP', value, 'is more than 32 segments deep');
  if (value.length > 1024) badPath('PATH_TOO_LONG', value, 'is over 1024 bytes');
  return segments;
}

/** The canonical text of a list of { path, size, sha256 } records, digested. */
function distHashOf(records) {
  const files = new Set();
  const directories = new Set();
  for (const { path: name } of records) {
    const segments = checkPath(name);
    if (files.has(name)) badPath('DUPLICATE_ENTRY', name, 'appears twice');
    files.add(name);
    for (let depth = 1; depth < segments.length; depth += 1) directories.add(segments.slice(0, depth).join('/'));
  }
  if (files.size === 0) refuse('DIST_EMPTY: dist/ holds no file', 'DIST_EMPTY');
  const folded = new Map();
  for (const name of [...files, ...directories]) {
    if (files.has(name) && directories.has(name)) badPath('FILE_DIR_CONFLICT', name, 'is both a file and a directory');
    const key = name.toLowerCase(); // Every name is ASCII by now.
    if (folded.has(key) && folded.get(key) !== name) {
      badPath('CASE_COLLISION', name, `differs only by letter case from ${quote(folded.get(key))}`);
    }
    folded.set(key, name);
  }
  // Every path is ASCII, so comparing strings compares bytes.
  const sorted = [...records].sort((a, b) => (a.path < b.path ? -1 : 1));
  const canonical = `mcpod-dist-v2\n${sorted.map((file) => `${file.sha256} ${file.size} ${file.path}\n`).join('')}`;
  return `mcpod-dist-v2:${sha256Hex(canonical)}`;
}

/** Extra fields that give an entry another name or size: zip64 and Unicode Path. A server refuses both. */
const REFUSED_EXTRA_FIELDS = [0x0001, 0x7075];
/** The end record, and the two zip64 records that can stand in for it. */
const END_SIGNATURES = [0x06054b50, 0x06064b50, 0x07064b50];
/** Two bits about compression, sizes after the data, and UTF-8 names. The others are encryption and patches. */
const KNOWN_FLAGS = 0x080e;
/** Version 4.5 of the format. What came later is compression and encryption that servers do not read. */
const NEWEST_VERSION = 45;

/**
 * Every entry the central directory lists, with its compressed bytes. Content is read later.
 *
 * ONE READING ONLY. A zip can be built so that two programs see different files in it, and then a person looks at one
 * and signs the other. So this reader does not look for the likeliest reading of an odd archive: it takes only an
 * archive in which every byte has one meaning. The end record is the last thing in the file, the central directory
 * ends where it starts, the entries fill the rest with no gap and no overlap, both headers of an entry agree,
 * nothing renames or resizes an entry, and there are no comments. Packaging tools write exactly that.
 */
function readZipEntries(archive) {
  const unsupported = (why) => refuse(`ENTRY_UNSUPPORTED: ${why}`, 'ENTRY_UNSUPPORTED');
  const u16 = (offset) => (offset + 2 <= archive.length ? archive.readUInt16LE(offset) : unsupported('truncated zip'));
  const u32 = (offset) => (offset + 4 <= archive.length ? archive.readUInt32LE(offset) : unsupported('truncated zip'));

  const end = archive.length - 22;
  if (end < 0 || u32(end) !== 0x06054b50 || u16(end + 20) !== 0) {
    unsupported('this is not a zip archive, or it has a comment or other data at its end');
  }
  const count = u16(end + 10);
  let at = u32(end + 16);
  if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== count) {
    unsupported('the archive is split across files');
  }
  // Readers look just before the end record for a zip64 one, whatever that place belongs to, and the server's own
  // zip library takes a plain end record found there as well.
  for (let offset = Math.max(0, end - 20); offset < end; offset += 1) {
    if (END_SIGNATURES.includes(u32(offset))) unsupported('the archive needs zip64, or has a second end record');
  }
  const directoryStart = at;

  const checkExtraFields = (name, offset, length) => {
    for (let field = offset; field + 4 <= offset + length; field += 4 + u16(field + 2)) {
      const id = u16(field);
      if (REFUSED_EXTRA_FIELDS.includes(id)) {
        unsupported(`${quote(name)} carries extra field 0x${id.toString(16).padStart(4, '0')}`);
      }
    }
  };

  const entries = [];
  const seen = new Set();
  for (let index = 0; index < count; index += 1) {
    if (u32(at) !== 0x02014b50) unsupported('the central directory is damaged');
    const nameLength = u16(at + 28);
    const rawName = archive.subarray(at + 46, at + 46 + nameLength);
    // latin1, so byte i is character i and any byte over 0x7f fails the path rules.
    const name = rawName.toString('latin1');
    const entry = {
      name,
      rawName,
      madeBy: u16(at + 4),
      needed: u16(at + 6),
      flags: u16(at + 8),
      method: u16(at + 10),
      time: u16(at + 12),
      date: u16(at + 14),
      crc: u32(at + 16),
      compressedSize: u32(at + 20),
      size: u32(at + 24),
      internalAttributes: u16(at + 36),
      externalAttributes: u32(at + 38),
      isDirectory: name.endsWith('/'),
    };
    const local = u32(at + 42);
    if (entry.flags & ~KNOWN_FLAGS || entry.needed > NEWEST_VERSION) {
      unsupported(`${quote(name)} is encrypted, or uses another feature servers do not read`);
    }
    if (u16(at + 32) !== 0) unsupported(`${quote(name)} has a comment`);
    if (entry.method !== 0 && entry.method !== 8) unsupported(`${quote(name)} uses compression method ${entry.method}`);
    if ([entry.compressedSize, entry.size, local].includes(0xffffffff)) unsupported(`${quote(name)} needs zip64`);
    if (entry.externalAttributes & 8) unsupported(`${quote(name)} is marked as a disk label, which unzip leaves out`);
    const type = (entry.externalAttributes >>> 16) & 0o170000;
    if (type !== 0 && type !== (entry.isDirectory ? 0o040000 : 0o100000)) {
      refuse(`NOT_REGULAR_FILE: ${quote(name)} is not a regular file`, 'NOT_REGULAR_FILE');
    }
    if (seen.has(name)) refuse(`DUPLICATE_ENTRY: ${quote(name)} appears twice`, 'DUPLICATE_ENTRY');
    seen.add(name);
    checkExtraFields(name, at + 46 + nameLength, u16(at + 30));
    at += 46 + nameLength + u16(at + 30);

    if (u32(local) !== 0x04034b50) unsupported(`${quote(name)} has no local header`);
    const localName = archive.subarray(local + 30, local + 30 + u16(local + 26));
    if (!localName.equals(rawName)) unsupported(`${quote(name)} has another name in its local header`);
    checkExtraFields(name, local + 30 + nameLength, u16(local + 28));
    const start = local + 30 + nameLength + u16(local + 28);
    const stop = start + entry.compressedSize;
    if (stop > archive.length) unsupported(`${quote(name)} is truncated`);
    // With bit 3 the checksum and the sizes follow the data, after a signature that is optional.
    const sizesFollow = (entry.flags & 8) !== 0;
    const sizes = !sizesFollow ? local + 14 : stop + (u32(stop) === 0x08074b50 ? 4 : 0);
    const agrees =
      u16(local + 6) === entry.flags &&
      u16(local + 8) === entry.method &&
      u32(sizes) === entry.crc &&
      u32(sizes + 4) === entry.compressedSize &&
      u32(sizes + 8) === entry.size;
    if (!agrees) unsupported(`${quote(name)} is described differently in its two headers`);
    entry.data = archive.subarray(start, stop);
    entry.from = local;
    entry.to = sizesFollow ? sizes + 12 : stop;
    entries.push(entry);
  }

  if (at !== end || u32(end + 12) !== end - directoryStart) {
    unsupported('the central directory does not fill the space it is given');
  }
  let filled = 0;
  for (const { name, from, to } of [...entries].sort((a, b) => a.from - b.from)) {
    if (from !== filled) unsupported(`there is data before ${quote(name)} that belongs to no entry, or to two`);
    filled = to;
  }
  if (filled !== directoryStart) unsupported('there is data after the last entry that belongs to no entry');
  return entries;
}

function contentOf(entry) {
  const corrupt = (why) => refuse(`ENTRY_CORRUPT: ${quote(entry.name)} ${why}`, 'ENTRY_CORRUPT');
  let content = entry.data;
  if (entry.method === 8) {
    let inflated;
    try {
      inflated = zlib.inflateRawSync(entry.data, { maxOutputLength: Math.max(entry.size, 1), info: true });
    } catch (error) {
      return corrupt(`could not be read (${error.message})`);
    }
    if (inflated.engine.bytesWritten !== entry.data.length) corrupt('has more data after its content');
    content = inflated.buffer;
  }
  if (content.length !== entry.size) corrupt('does not have the size the archive declares');
  if (zlib.crc32(content) >>> 0 !== entry.crc) corrupt('does not match its checksum');
  return content;
}

/**
 * Open a package: `mcp-plugin.json` and dist/, optionally inside one wrapper folder, and nothing else.
 * Returns its hash as computed from the files, which is what gets signed.
 */
function openPackage(archive) {
  const entries = readZipEntries(archive);
  if (entries.reduce((total, entry) => total + entry.size, 0) > MAX_UNPACKED_BYTES) {
    refuse('The package unpacks to more than 1 GiB.');
  }
  const wrapper = `${entries[0]?.name.split('/')[0] ?? ''}/`;
  const wrapped =
    wrapper !== '/' &&
    entries.every((entry) => entry.name.startsWith(wrapper)) &&
    entries.some((entry) => entry.name === wrapper + MANIFEST);
  if (wrapped) checkPath(wrapper.slice(0, -1));
  const root = wrapped ? wrapper : '';

  let manifestEntry;
  const records = [];
  const directoryNames = [];
  for (const entry of entries) {
    const name = entry.name.slice(root.length);
    if (entry.isDirectory && contentOf(entry).length > 0) {
      refuse(`ENTRY_UNSUPPORTED: ${quote(entry.name)} is a directory with content`, 'ENTRY_UNSUPPORTED');
    }
    if ((wrapped && name === '') || name === 'dist/') continue;
    if (name === MANIFEST) {
      manifestEntry = entry;
    } else if (!name.startsWith('dist/')) {
      badPath('ENTRY_OUTSIDE_DIST', entry.name, `sits outside dist/. A package holds ${MANIFEST} and dist/ only`);
    } else if (entry.isDirectory) {
      checkPath(name.slice(5, -1));
      directoryNames.push(name.slice(5, -1));
    } else {
      records.push({ path: name.slice(5), entry });
    }
  }
  if (!manifestEntry) refuse(`MANIFEST_MISSING: the archive has no ${MANIFEST}`, 'MANIFEST_MISSING');
  const hash = distHashOf(
    records.map(({ path: name, entry }) => {
      const content = contentOf(entry);
      return { path: name, size: content.length, sha256: sha256Hex(content) };
    }),
  );
  checkDirectoryEntries(
    records.map((record) => record.path),
    directoryNames,
  );

  const manifestBytes = contentOf(manifestEntry);
  return { entries, manifestEntry, manifestBytes, hash, fileCount: records.length };
}

/** Directory entries are not hashed, but the installer refuses one that clashes with a file's path. */
function checkDirectoryEntries(files, directoryNames) {
  const folded = new Map();
  for (const file of files) {
    const segments = file.split('/');
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const name = segments.slice(0, depth).join('/');
      folded.set(name.toLowerCase(), name);
    }
  }
  const fileSet = new Set(files);
  for (const name of directoryNames) {
    if (fileSet.has(name)) badPath('FILE_DIR_CONFLICT', name, 'is both a file and a directory');
    const prior = folded.get(name.toLowerCase());
    if (prior !== undefined && prior !== name) {
      badPath('CASE_COLLISION', name, `differs only by letter case from ${quote(prior)}`);
    }
    folded.set(name.toLowerCase(), name);
  }
}

/** openPackage, plus the manifest: it has to declare the hash the files have. */
function openSignablePackage(archive) {
  const opened = openPackage(archive);
  let manifest;
  try {
    manifest = JSON.parse(opened.manifestBytes.toString('utf8'));
  } catch (error) {
    refuse(`${MANIFEST} is not valid JSON (${error.message}).`);
  }
  if (manifest?.signatures !== undefined && !Array.isArray(manifest.signatures)) {
    refuse(`${MANIFEST} has a "signatures" field that is not a list.`);
  }
  const declared = manifest?.dist?.hash;
  if (typeof declared !== 'string' || !DIST_HASH_PATTERN.test(declared)) {
    refuse(`${MANIFEST} declares no mcpod-dist-v2 hash in dist.hash. Build the package with the current packager.`);
  }
  if (declared !== opened.hash) {
    refuse(
      `DIST_HASH_MISMATCH: the package was changed after it was built.\n  ${MANIFEST} says  ${declared}\n` +
        `  the files give         ${opened.hash}\nBuild it again, then sign the new package.`,
      'DIST_HASH_MISMATCH',
    );
  }
  return { ...opened, manifest };
}

/**
 * The same archive with one entry's content replaced. Every other entry keeps its compressed bytes, so
 * nothing under dist/ is recompressed. Extra fields and comments (timestamps, mostly) are left out.
 */
function rewriteArchive(entries, replaced, content) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const original of entries) {
    const entry =
      original === replaced
        ? {
            ...original,
            method: 8,
            data: zlib.deflateRawSync(content),
            crc: zlib.crc32(content) >>> 0,
            size: content.length,
          }
        : original;
    // Bit 3 says the sizes follow the data; here they are always in the header.
    const shared = Buffer.alloc(24);
    shared.writeUInt16LE(Math.max(entry.needed, 20), 0);
    shared.writeUInt16LE(entry.flags & ~8, 2);
    shared.writeUInt16LE(entry.method, 4);
    shared.writeUInt16LE(entry.time, 6);
    shared.writeUInt16LE(entry.date, 8);
    shared.writeUInt32LE(entry.crc, 10);
    shared.writeUInt32LE(entry.data.length, 14);
    shared.writeUInt32LE(entry.size, 18);
    shared.writeUInt16LE(entry.rawName.length, 22);

    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), shared, Buffer.alloc(2), entry.rawName, entry.data]);
    const rest = Buffer.alloc(16);
    rest.writeUInt16LE(entry.internalAttributes, 6);
    rest.writeUInt32LE(entry.externalAttributes, 8);
    rest.writeUInt32LE(offset, 12);
    const madeBy = Buffer.alloc(2);
    madeBy.writeUInt16LE(entry.madeBy);
    centrals.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2]), madeBy, shared, rest, entry.rawName]));
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

/** The package as an archive that also carries `entry` in its manifest's signatures. */
function withSignature(opened, entry) {
  const kept = (opened.manifest.signatures ?? []).filter((signature) => signature?.keyId !== entry.keyId);
  if (kept.length >= MAX_SIGNATURES) refuse(`The package already carries ${MAX_SIGNATURES} signatures.`);
  const manifest = { ...opened.manifest, signatures: [...kept, entry] };
  const content = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const archive = rewriteArchive(opened.entries, opened.manifestEntry, content);
  // Read back what is about to be written: the files must still hash to what was signed.
  if (openPackage(archive).hash !== opened.hash) throw new Error('the signed copy does not match the package');
  return archive;
}

module.exports = { distHashOf, openPackage, openSignablePackage, withSignature };
