import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';

import { maxArchiveFileBytes } from '../integrity/archive-limits';

/**
 * WHAT A LOCAL INSTALL READS: one regular file of a bounded size, once, or a directory.
 *
 * `source` is a caller's string, so it can name anything this process can open. A device or a FIFO
 * has no end to read to, and a read of one can also block a worker thread for good. So:
 *
 *   - the path is stat'ed first and only a regular file is ever opened, because opening a device is
 *     itself an action on some of them;
 *   - the descriptor is opened without following a link and without blocking, and fstat'ed, so what
 *     was checked is what is read even if the path was swapped in between;
 *   - the size is checked before a byte is read, and exactly that many bytes are read.
 *
 * The bytes come back to the caller, and the checksum, the signature checks and the import all work
 * on that one buffer.
 */

/** Longest path an install accepts. PATH_MAX on Linux. */
const MAX_SOURCE_PATH_LENGTH = 4096;

export type InstallSourceErrorCode =
  | 'INSTALL_SOURCE_INVALID'
  | 'INSTALL_SOURCE_OUTSIDE_ROOTS'
  | 'INSTALL_SOURCE_NOT_REGULAR'
  | 'INSTALL_SOURCE_TOO_LARGE'
  | 'INSTALL_SOURCE_EMPTY'
  | 'INSTALL_SOURCE_CHANGED';

export class InstallSourceError extends Error {
  readonly code: InstallSourceErrorCode;

  constructor(code: InstallSourceErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.name = 'InstallSourceError';
    this.code = code;
  }
}

export type LocalInstallSource = { kind: 'directory'; path: string } | { kind: 'archive'; path: string; bytes: Buffer };

const OPEN_FLAGS = fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0);

function notRegular(cause?: unknown): InstallSourceError {
  return new InstallSourceError(
    'INSTALL_SOURCE_NOT_REGULAR',
    'the install source is neither a regular file nor a directory. Name a plugin .zip or a plugin directory.',
    cause === undefined ? undefined : { cause },
  );
}

/**
 * The directories local installs are limited to, from PLUGIN_INSTALL_SOURCE_ROOTS: absolute paths
 * separated as PATH is. Empty when it is unset, which limits nothing.
 */
export function installSourceRoots(): string[] {
  const entries = (process.env.PLUGIN_INSTALL_SOURCE_ROOTS ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    if (!path.isAbsolute(entry)) {
      throw new Error(`PLUGIN_INSTALL_SOURCE_ROOTS holds ${JSON.stringify(entry)}, which is not an absolute path.`);
    }
  }
  return entries.map((entry) => path.resolve(entry));
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function outsideRoots(): InstallSourceError {
  return new InstallSourceError(
    'INSTALL_SOURCE_OUTSIDE_ROOTS',
    'the install source is outside the directories PLUGIN_INSTALL_SOURCE_ROOTS allows.',
  );
}

/**
 * The real path of a source, refused when it is outside the allowed roots. The path as written is
 * checked before anything on disk is touched, so a path outside the roots gets the same answer
 * whether or not something is there; the resolved one is checked again, so a link does not lead out.
 */
async function resolveSourcePath(source: string): Promise<string> {
  if (source.length === 0 || source.length > MAX_SOURCE_PATH_LENGTH || source.includes('\0')) {
    throw new InstallSourceError(
      'INSTALL_SOURCE_INVALID',
      `the install source must be a path of 1 to ${MAX_SOURCE_PATH_LENGTH} characters.`,
    );
  }
  const lexical = path.resolve(source);
  const roots = installSourceRoots();
  if (roots.length > 0 && !roots.some((root) => isInside(root, lexical))) {
    throw outsideRoots();
  }
  const resolved = await fs.realpath(lexical);
  if (roots.length > 0) {
    const realRoots = await Promise.all(roots.map((root) => fs.realpath(root).catch(() => root)));
    if (!realRoots.some((root) => isInside(root, resolved))) {
      throw outsideRoots();
    }
  }
  return resolved;
}

/** Read exactly `size` bytes, and refuse a file that turns out to hold more or fewer. */
export async function readExactly(handle: fs.FileHandle, size: number): Promise<Buffer> {
  const content = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(content, offset, size - offset, offset);
    if (bytesRead === 0) {
      break;
    }
    offset += bytesRead;
  }
  if (offset !== size || (await handle.read(Buffer.alloc(1), 0, 1, size)).bytesRead !== 0) {
    throw new InstallSourceError('INSTALL_SOURCE_CHANGED', 'the install source changed size while it was being read.');
  }
  return content;
}

/** Look at a local install source, and read it when it is an archive. */
export async function openLocalInstallSource(source: string): Promise<LocalInstallSource> {
  const resolved = await resolveSourcePath(source);
  const found = await fs.stat(resolved);
  if (found.isDirectory()) {
    return { kind: 'directory', path: resolved };
  }
  if (!found.isFile()) {
    throw notRegular();
  }

  let handle: fs.FileHandle;
  try {
    handle = await fs.open(resolved, OPEN_FLAGS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ELOOP') {
      throw notRegular(error);
    }
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw notRegular();
    }
    const limit = maxArchiveFileBytes();
    if (stats.size > limit) {
      throw new InstallSourceError(
        'INSTALL_SOURCE_TOO_LARGE',
        `the install source is larger than the ${limit}-byte limit, so it was not read. The limit comes from ` +
          'PLUGIN_MAX_ARCHIVE_FILE_BYTES, or from PLUGIN_MAX_DOWNLOAD_BYTES while that is unset (a byte count).',
      );
    }
    // Also what a file under /proc reports, whose content has no size to check.
    if (stats.size === 0) {
      throw new InstallSourceError('INSTALL_SOURCE_EMPTY', 'the install source is an empty file.');
    }
    return { kind: 'archive', path: resolved, bytes: await readExactly(handle, stats.size) };
  } finally {
    await handle.close();
  }
}
