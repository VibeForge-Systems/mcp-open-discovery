import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';

import type { PluginManifestV2 } from '../../types';
import { computeDistHash, computeDistHashFromZip } from '../integrity/hash-utils';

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

  const manifest = JSON.parse(manifestEntry.getData().toString('utf8')) as PluginManifestV2;
  if (manifest.manifestVersion !== '2') {
    throw new Error('Plugin archive must contain a v2 manifest');
  }

  const computedHash = computeDistHashFromZip(zip);
  if (computedHash.toLowerCase() !== manifest.dist.hash.toLowerCase()) {
    throw new Error(`dist hash mismatch: manifest=${manifest.dist.hash} computed=${computedHash}`);
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpod-plugin-'));
  zip.extractAllTo(tempRoot, true);
  return {
    manifest,
    archiveData,
    extractedPath: rootPrefix ? path.join(tempRoot, rootPrefix) : tempRoot,
  };
}

// Guard against zip-slip. A crafted entry name (../../evil.js, an absolute path, or a Windows
// drive/backslash path) would let extractAllTo write OUTSIDE the extraction root. The extraction
// root is always a fresh temp dir, so safety reduces to: the entry is a relative path that does
// not traverse upward. Validated against a synthetic root so backslash/absolute forms are caught
// cross-platform.
export function assertSafeZipEntry(entryName: string): void {
  const normalized = entryName.replace(/\\/g, '/');
  if (normalized.startsWith('/') || path.isAbsolute(normalized) || /^[a-zA-Z]:\//.test(normalized)) {
    throw new Error(`Unsafe zip entry (absolute path / path traversal): ${entryName}`);
  }
  const syntheticRoot = path.resolve('/__mcpod_zip_root__');
  const dest = path.resolve(syntheticRoot, normalized);
  const rel = path.relative(syntheticRoot, dest);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe zip entry (path traversal): ${entryName}`);
  }
}