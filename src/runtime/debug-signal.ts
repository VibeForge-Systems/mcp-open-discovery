/**
 * NODE OPENS ITS DEBUGGER WHEN IT GETS A SIGUSR1, AND A SANDBOXED PLUGIN CAN SEND ONE.
 *
 * Node's permission model has no rule for signals, and the sandbox child runs as the server's own
 * account, so the operating system delivers what it sends. A debugger on a loopback port would give code
 * in the child everything the host has. `--disable-sigusr1` turns the activation off from the first
 * instruction, and every launcher this repository ships passes it. A launch without it gets a listener
 * of our own instead, installed before the child exists, which takes the signal away from the debugger.
 */

import inspector from 'inspector';

import { createLogger } from '../utils';

const logger = createLogger('DEBUG_SIGNAL');

const FLAG = '--disable-sigusr1';

export type DebugSignalGuard = 'flag' | 'listener';

/** Nothing on this platform keeps a sandboxed process from opening the host's debugger. */
export class DebugSignalUnguardedError extends Error {
  readonly code = 'ERR_DEBUG_SIGNAL_UNGUARDED';

  constructor() {
    super(
      `No plugin is run in the sandbox, because this process was started without ${FLAG} and a ` +
        `sandboxed plugin could open its debugger. Start the server with: node ${FLAG} dist-ts/src/main.js`,
    );
    this.name = 'DebugSignalUnguardedError';
  }
}

/** Whether this process was started with debugger activation by signal turned off. */
export function hasDebugSignalFlag(
  execArgv: readonly string[] = process.execArgv,
  nodeOptions: string = process.env.NODE_OPTIONS ?? '',
): boolean {
  // The command line is read after NODE_OPTIONS, and the last spelling wins.
  const spelled = [...nodeOptions.split(/\s+/), ...execArgv].filter(
    (argument) => argument === FLAG || argument === '--no-disable-sigusr1',
  );
  return spelled.at(-1) === FLAG;
}

let guard: DebugSignalGuard | null = null;

/**
 * Make sure a signal cannot open this process's debugger, and say how. Called before the sandbox child
 * is spawned. Throws where only the flag can do it: Windows has no SIGUSR1 to listen for, and activates
 * the debugger another way.
 */
export function guardDebugSignal(platform: NodeJS.Platform = process.platform): DebugSignalGuard {
  if (inspector.url() !== undefined) {
    logger.warn(
      'The debugger of this process is open, and a sandboxed plugin can connect to it. Use it for development only',
    );
  }
  if (guard) {
    return guard;
  }
  if (hasDebugSignalFlag()) {
    guard = 'flag';
    return guard;
  }
  if (platform === 'win32') {
    throw new DebugSignalUnguardedError();
  }
  let reported = false;
  process.on('SIGUSR1', () => {
    // Once: whoever sends the signal must not decide how often this server writes to its log.
    if (!reported) {
      reported = true;
      logger.warn('Ignored a SIGUSR1, which this server does not use; later ones are not logged');
    }
  });
  guard = 'listener';
  logger.warn(
    `Started without ${FLAG}; SIGUSR1 is ignored instead. Add the flag to the command that starts the server`,
  );
  return guard;
}
