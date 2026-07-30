import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';

import type { PluginManifestV2 } from '../../types';
import {
  assertArchiveWithinLimits,
  extractArchiveBounded,
  maxManifestBytes,
  readEntryBounded,
} from '../integrity/archive-limits';
import { computeDistHash, computeDistHashFromZip } from '../integrity/hash-utils';
import { assertValidPluginIdentity } from '../manifest-identity';

export interface LocalImportResult {
  manifest: PluginManifestV2;
  archiveData: Buffer;
  extractedPath: string;
}

export interface LocalImportOptions {
  // Built-in plugins are compiled from in-repo source at build time, so the committed
  // manifest.dist.hash is self-referential: a byte-identical build is not guaranteed across
  // toolchains/platforms, and the hash adds no security over trusting the source itself.
  // Skip the equality check for first-party built-in loads; keep it for third-party installs.
  verifyDistHash?: boolean;
}

async function importPluginFromDirectory(
  directoryPath: string,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  const manifestPath = path.join(directoryPath, 'mcp-plugin.json');
  if (!fsSync.existsSync(manifestPath)) {
    throw new Error('Plugin directory is missing mcp-plugin.json');
  }

  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as PluginManifestV2;
  if (manifest.manifestVersion !== '2') {
    throw new Error('Plugin directory must contain a v2 manifest');
  }
  // The choke point. manifest.name and manifest.version are the only inputs to the plugin
  // id, and the id is joined onto a filesystem root to pick the install directory — so they
  // are validated here, at the earliest moment untrusted bytes have become a manifest object
  // and before anything expensive or filesystem-touching happens.
  assertValidPluginIdentity(manifest);

  const distDir = path.join(directoryPath, 'dist');
  if (options.verifyDistHash !== false) {
    const computedHash = computeDistHash(distDir).hash;
    if (computedHash.toLowerCase() !== manifest.dist.hash.toLowerCase()) {
      throw new Error(`dist hash mismatch: manifest=${manifest.dist.hash} computed=${computedHash}`);
    }
  }

  return {
    manifest,
    archiveData: Buffer.alloc(0),
    extractedPath: directoryPath,
  };
}

function findPluginRoot(entries: string[]): string {
  const topLevel = Array.from(new Set(entries.map((entry) => entry.split('/')[0]).filter(Boolean)));
  return topLevel.length === 1 ? topLevel[0] ?? '' : '';
}

export async function importPluginFromFile(
  filePath: string,
  options: LocalImportOptions = {},
): Promise<LocalImportResult> {
  const stats = await fs.stat(filePath);
  if (stats.isDirectory()) {
    return importPluginFromDirectory(filePath, options);
  }

  const archiveData = await fs.readFile(filePath);
  const zip = new AdmZip(archiveData);
  // Reject zip-slip (path traversal / absolute-path) entries up front, before any archive
  // content is read or extracted, so a malicious archive is rejected before extraction.
  for (const entry of zip.getEntries()) {
    assertSafeZipEntry(entry.entryName);
  }
  const entryNames = zip.getEntries().map((entry) => entry.entryName);
  const rootPrefix = findPluginRoot(entryNames);
  const manifestEntry = zip.getEntry(rootPrefix ? `${rootPrefix}/mcp-plugin.json` : 'mcp-plugin.json');
  if (!manifestEntry) {
    throw new Error('Plugin archive is missing mcp-plugin.json');
  }

  // The FIRST byte of archive content anyone reads — before identity validation, before the dist
  // hash, before every other limit — so it needs its own bound rather than inheriting one. A
  // declared-size-0 mcp-plugin.json carrying a real 900 MiB drove peak RSS to 1,935,892 KB and
  // was SIGKILLed (exit 137) under a 1200 MB cap when this was a plain getData().
  const manifestBytes = readEntryBounded(manifestEntry, maxManifestBytes(), 'Plugin manifest');
  const manifest = JSON.parse(manifestBytes.toString('utf8')) as PluginManifestV2;
  if (manifest.manifestVersion !== '2') {
    throw new Error('Plugin archive must contain a v2 manifest');
  }
  // Both install paths funnel through here — the URL path (plugin-manager loadInstallArtifact
  // writes the download to a temp file and calls this) and the local-file path — so this is
  // the one place identity has to be right. Deliberately BEFORE computeDistHashFromZip and
  // before extractAllTo: it is the earliest point the manifest exists, and it precedes every
  // expensive and every filesystem operation.
  assertValidPluginIdentity(manifest);

  const computedHash = computeDistHashFromZip(zip);
  if (computedHash.toLowerCase() !== manifest.dist.hash.toLowerCase()) {
    throw new Error(`dist hash mismatch: manifest=${manifest.dist.hash} computed=${computedHash}`);
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpod-plugin-'));
  // Extraction is a separate hazard with a separate blast radius from hashing: it writes to DISK,
  // and it writes EVERY entry, not just dist/ ones. A bomb parked in `assets/` is invisible to the
  // dist-only hashing loop, so an archive whose dist/ hash genuinely matches its manifest still
  // gets here with an arbitrary payload in tow — measured at 805,306,607 bytes written from a
  // 783,417-byte bundle, with error=null.
  //
  // assertArchiveWithinLimits is kept as the cheap fast path (it also carries the entry-COUNT
  // bound, which nothing else enforces), but it reads declared sizes and a bomb simply declares 0.
  // extractArchiveBounded is what actually holds: one bounded inflate per entry against a shared
  // cumulative budget, refusing before the allocation and therefore before the write.
  // zip.extractAllTo cannot be made safe from out here — it calls entry.getData() internally.
  assertArchiveWithinLimits(zip, 'Plugin archive');
  extractArchiveBounded(zip, tempRoot, 'Plugin archive');
  return {
    manifest,
    archiveData,
    extractedPath: rootPrefix ? path.join(tempRoot, rootPrefix) : tempRoot,
  };
}

// Guard against zip-slip. A crafted entry name (../../evil.js, an absolute path, or a Windows
// drive/backslash path) would let extractAllTo write OUTSIDE the extraction root. The extraction
// root is always a fresh temp dir, so safety reduces to: the entry is a relative, separator-clean
// path that does not traverse upward. Traversal is validated against a synthetic root so the
// result does not depend on the host platform.
//
// This REJECTS where adm-zip would silently REWRITE — Utils.sanitize() quietly relocates an
// escaping path into the target root rather than erroring, so without this guard a hostile
// archive would install "successfully". Rejecting is the security property; containment alone
// is not, because a rewritten path still differs from the path the integrity hash covered.
export function assertSafeZipEntry(entryName: string): void {
  if (entryName === '') {
    throw new Error('Unsafe zip entry (empty entry name)');
  }
  // Reject a literal backslash outright rather than folding it to '/'. APPNOTE 4.4.17.1 mandates
  // '/' as the path separator, so a backslash is already non-conformant — and accepting it opens a
  // hash bypass: adm-zip's Utils.canonical folds '\' to '/' at EXTRACTION time, but the dist-hash
  // marker (/(?:^|\/)dist\//, hash-utils.ts) matches the RAW name. So `dist\index.js` is invisible
  // to the integrity hash yet lands on `<root>/dist/index.js`, where it overwrites the hashed
  // `dist/index.js` (extractAllTo writes with overwrite=true and the later entry wins). An archive
  // carrying both names therefore hashes byte-identically to the benign one while extracting
  // attacker-controlled bytes. Verified against all 11 committed built-in archives (7077 entries):
  // none contains a backslash, so rejecting it costs nothing on conforming input.
  if (entryName.includes('\\')) {
    throw new Error(`Unsafe zip entry (backslash path separator): ${entryName}`);
  }
  // Any `X:`-prefixed name, not just `X:/`. On Windows `C:evil.js` is DRIVE-RELATIVE — path.resolve
  // reads it against that drive's working directory, which is outside the extraction root.
  if (entryName.startsWith('/') || path.isAbsolute(entryName) || /^[a-zA-Z]:/.test(entryName)) {
    throw new Error(`Unsafe zip entry (absolute path / path traversal): ${entryName}`);
  }
  const syntheticRoot = path.resolve('/__mcpod_zip_root__');
  const dest = path.resolve(syntheticRoot, entryName);
  const rel = path.relative(syntheticRoot, dest);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe zip entry (path traversal): ${entryName}`);
  }
}