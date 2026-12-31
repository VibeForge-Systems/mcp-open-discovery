/**
 * Whether an HTTP request to this server was sent by its own sandbox child.
 *
 * The child's network is not restricted, so it can reach the server's own port, and with OAuth off the
 * server asks no caller for a token. The kernel knows who holds the other end of a connection on this
 * machine: `/proc/net/tcp` gives the socket's inode, and `/proc/<pid>/fd` lists the inodes a process
 * has open. The child cannot start another process and cannot hand a socket to one, so a connection
 * that is not in its table is not its own.
 *
 * This needs Linux. A request that reaches the server through another process, a reverse proxy for
 * example, is that process's connection and is not recognised.
 */

import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';

import type { RequestHandler } from 'express';

import { createLogger } from '../utils/logger';

const logger = createLogger('SANDBOX');

/** The children of this process that have run plugin code, added by the supervisor. */
const childPids = new Set<number>();

/** The child decides how often it is refused, so not every refusal is a line of the log. */
const REFUSAL_LOG_INTERVAL_MS = 60_000;

const TCP_ESTABLISHED = '01';
const MAPPED_IPV4 = '00000000000000000000ffff';

export function registerSandboxChild(pid: number): void {
  childPids.add(pid);
}

/** 32 hexadecimal digits for an address as Node prints it; an IPv4 address in its IPv6-mapped form. */
function addressKey(address: string): string {
  let text = address.replace(/%.*$/, '');
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const hex = dotted
      .slice(1)
      .map((part) => Number(part).toString(16).padStart(2, '0'))
      .join('');
    if (!text.includes(':')) {
      return MAPPED_IPV4 + hex;
    }
    text = `${text.slice(0, dotted.index)}${hex.slice(0, 4)}:${hex.slice(4)}`;
  }
  const [head = '', tail] = text.toLowerCase().split('::');
  const groups = (part: string) => (part === '' ? [] : part.split(':').map((group) => group.padStart(4, '0')));
  const left = groups(head);
  const right = groups(tail ?? '');
  return [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0000'), ...right].join('');
}

/** `ADDRESS:PORT` of a kernel table row in the same form. The kernel prints 32-bit words in host order. */
function endpointKey(column: string, littleEndian: boolean): string {
  const [address = '', port = ''] = column.toLowerCase().split(':');
  const words = (address.match(/.{8}/g) ?? []).map((word) =>
    littleEndian ? (word.match(/../g) ?? []).reverse().join('') : word,
  );
  return `${words.length === 1 ? MAPPED_IPV4 : ''}${words.join('')}:${port}`;
}

const endpoint = (address: string, port: number) => `${addressKey(address)}:${port.toString(16).padStart(4, '0')}`;

interface PeerSocket {
  /** The inode of the peer's socket: '0' when no process holds it any more, null when it is not listed. */
  inode: string | null;
  /** This server's end of the connection is established. */
  established: boolean;
}

/** Look one connection up in the text of the kernel's tables. Exported for its test. */
export function findPeer(tables: readonly string[], peer: string, own: string, littleEndian = true): PeerSocket {
  const found: PeerSocket = { inode: null, established: false };
  for (const table of tables) {
    for (const line of table.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10) {
        continue;
      }
      const local = endpointKey(columns[1] ?? '', littleEndian);
      const remote = endpointKey(columns[2] ?? '', littleEndian);
      if (local === peer && remote === own) {
        found.inode = columns[9] ?? null;
      } else if (local === own && remote === peer) {
        found.established = columns[3] === TCP_ESTABLISHED;
      }
    }
  }
  return found;
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function readTables(): string[] {
  const tables = [readFileSync('/proc/net/tcp', 'utf8')];
  try {
    tables.push(readFileSync('/proc/net/tcp6', 'utf8'));
  } catch {
    // No IPv6 on this machine.
  }
  return tables;
}

/** The sandbox children alive now. A pid that is no longer a child of this process is forgotten. */
function liveChildren(): number[] {
  for (const pid of childPids) {
    let parent: string | undefined;
    try {
      parent = /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    } catch {
      // Gone.
    }
    if (parent !== String(process.pid)) {
      childPids.delete(pid);
    }
  }
  return [...childPids];
}

function holdsSocket(pid: number, inode: string): boolean {
  let descriptors: string[];
  try {
    descriptors = readdirSync(`/proc/${pid}/fd`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  return descriptors.some((descriptor) => {
    try {
      return readlinkSync(`/proc/${pid}/fd/${descriptor}`) === `socket:[${inode}]`;
    } catch {
      return false;
    }
  });
}

function isOwnAddress(address: string): boolean {
  const key = addressKey(address);
  return (
    key.startsWith(`${MAPPED_IPV4}7f`) ||
    Object.values(networkInterfaces()).some((entries) => entries?.some((entry) => addressKey(entry.address) === key))
  );
}

/**
 * Whether the sandbox child sent this. A connection from this machine whose other end nobody holds any
 * more counts as the child's: it may have sent the request and closed the socket, and nobody is left
 * to read the answer.
 */
export function isSandboxPeer(socket: Socket): boolean {
  const { remoteAddress, remotePort, localAddress, localPort } = socket;
  if (childPids.size === 0) {
    return false;
  }
  if (!remoteAddress || !remotePort || !localAddress || !localPort) {
    return true;
  }
  if (!isOwnAddress(remoteAddress)) {
    return false;
  }
  const look = () =>
    findPeer(readTables(), endpoint(remoteAddress, remotePort), endpoint(localAddress, localPort), LITTLE_ENDIAN);
  // Every answer is confirmed by a second look, because the child can close its socket between two
  // reads: an end that has the same holder before and after the child was asked is not the child's.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { inode, established } = look();
    if (inode === '0') {
      return true;
    }
    if (inode !== null && liveChildren().some((pid) => holdsSocket(pid, inode))) {
      return true;
    }
    const again = look();
    // Not listed, on a connection that is up: a process in another network namespace that shares this
    // address.
    if (again.inode === inode && (inode !== null || (established && again.established))) {
      return false;
    }
  }
  return true;
}

/** Why connections of the child cannot be told apart here, or null when they can. */
export function sandboxPeerCheckProblem(platform: NodeJS.Platform = process.platform): string | null {
  if (platform !== 'linux') {
    return `it needs Linux, and this is ${platform}`;
  }
  try {
    readTables();
    for (const pid of liveChildren()) {
      readdirSync(`/proc/${pid}/fd`);
    }
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const verdicts = new WeakMap<Socket, boolean>();
let checkFailureLogged = false;

/**
 * Whether the sandbox child sent what arrives on this connection. The verdict holds for the life of
 * the connection. Where the check cannot be made the answer is no, and the log says so once.
 */
export function isFromSandbox(socket: Socket): boolean {
  if (childPids.size === 0) {
    return false;
  }
  let fromSandbox = verdicts.get(socket);
  if (fromSandbox === undefined) {
    try {
      fromSandbox = isSandboxPeer(socket);
    } catch (error) {
      fromSandbox = false;
      if (!checkFailureLogged) {
        checkFailureLogged = true;
        logger.warn('Could not check whether a request came from the sandbox child, and served it', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    verdicts.set(socket, fromSandbox);
  }
  return fromSandbox;
}

/** Refuses a request that the sandbox child sent. */
export function refuseSandboxPeers(): RequestHandler {
  const refusedConnections = new WeakSet<Socket>();
  let refusals = 0;
  let refusalLoggedAt = -Infinity;
  return (request, response, next) => {
    const { socket } = request;
    if (!isFromSandbox(socket)) {
      next();
      return;
    }
    if (!refusedConnections.has(socket)) {
      refusedConnections.add(socket);
      refusals += 1;
      const now = Date.now();
      if (now - refusalLoggedAt >= REFUSAL_LOG_INTERVAL_MS) {
        refusalLoggedAt = now;
        logger.warn('Refused a connection to this server from its sandbox child', { sinceStart: refusals });
      }
    }
    response.status(403).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Forbidden: a sandboxed plugin cannot use this server' },
      id: null,
    });
  };
}

/** At start-up: say so when nothing keeps a routed plugin from calling this server. */
export function warnIfSandboxCanCallServer(oauthEnabled: boolean): void {
  if (oauthEnabled || childPids.size === 0) {
    return;
  }
  const problem = sandboxPeerCheckProblem();
  if (problem) {
    logger.warn(
      'OAuth is off and a plugin runs in the sandbox, which can call every tool of this server over HTTP: ' +
        `its requests cannot be recognised here (${problem}). Set OAUTH_ENABLED=true to require a token`,
    );
  }
}
