// CANONICAL runner for external programs. This file is the single source of truth; the per-plugin
// plugins/src/<name>/src/command.ts copies are generated from it by plugins/scripts/sync-shared.js.
// Do NOT edit the per-plugin copies directly — edit this file and run
// `node plugins/scripts/sync-shared.js`. Only plugins that hold a src/command.ts vendor it.
//
// Every child process of nmap, snmp and net-utils starts here, so that each one has a minimal
// environment, a deadline, an output cap, a place in one process-wide queue, and an end when its
// caller goes away.
import { spawn } from 'node:child_process';

/** Commands running at the same moment, over every plugin and every session of this server. */
export const MAX_RUNNING_COMMANDS = 32;
/** Commands that may wait for a place. One discovery call queues at most its own pool. */
export const MAX_WAITING_COMMANDS = 1024;
/** Bytes kept from each of stdout and stderr. Reaching the cap on stdout stops the command. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
/** Between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2000;
/** After SIGKILL, for a pipe that a grandchild still holds open. */
const SETTLE_GRACE_MS = 1000;

/**
 * What a child inherits. The server's own environment can hold the credential master key, broker
 * and OAuth secrets, and variables that steer these programs; none of them is a child's business.
 */
const INHERITED = new Set([
  'PATH',
  'HOME',
  'LANG',
  'LANGUAGE',
  'TZ',
  // Windows cannot start most programs without these.
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
]);

/** The environment for one child: the list above, LC_*, and the names the plugin adds. */
export function childEnvironment(
  additional: readonly string[] = [],
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const allowed = new Set([...INHERITED, ...additional]);
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    // Windows names are case-insensitive, and it spells PATH as Path.
    const key = process.platform === 'win32' ? name.toUpperCase() : name;
    if (value !== undefined && (allowed.has(key) || key.startsWith('LC_'))) {
      env[name] = value;
    }
  }
  return env;
}

interface CommandGate {
  running: number;
  readonly waiting: Array<() => void>;
}

/**
 * One gate per process. Each plugin is its own bundle with its own copy of this module, so the
 * count lives under a registered symbol, where every copy finds the same one.
 */
function commandGate(): CommandGate {
  const key = Symbol.for('mcp-open-discovery.external-commands.v1');
  const holder = globalThis as unknown as Record<symbol, CommandGate | undefined>;
  return (holder[key] ??= { running: 0, waiting: [] });
}

function abortError(): Error {
  return new Error('The call was cancelled, so the command was stopped');
}

async function enterGate(signal: AbortSignal | undefined): Promise<void> {
  const gate = commandGate();
  if (signal?.aborted) {
    throw abortError();
  }
  if (gate.running < MAX_RUNNING_COMMANDS) {
    gate.running += 1;
    return;
  }
  if (gate.waiting.length >= MAX_WAITING_COMMANDS) {
    throw new Error('The server is already running too many commands. Try again later.');
  }
  await new Promise<void>((resolve, reject) => {
    const admit = (): void => {
      signal?.removeEventListener('abort', leave);
      resolve();
    };
    const leave = (): void => {
      const index = gate.waiting.indexOf(admit);
      if (index !== -1) {
        gate.waiting.splice(index, 1);
        reject(abortError());
      }
    };
    gate.waiting.push(admit);
    signal?.addEventListener('abort', leave, { once: true });
  });
}

function leaveGate(): void {
  const gate = commandGate();
  // The place passes straight to the next in line, so `running` does not change.
  const next = gate.waiting.shift();
  if (next) {
    next();
  } else {
    gate.running -= 1;
  }
}

/** The program was still running at its deadline and was stopped. */
export class CommandDeadlineError extends Error {}

/** The start of what a stopped program wrote to stderr, on the error that reports the stop. */
export function stderrOf(error: unknown): string {
  const stderr = (error as { commandStderr?: unknown } | null | undefined)?.commandStderr;
  return typeof stderr === 'string' ? stderr : '';
}

export interface RunOptions {
  /** Time the command may run, not counting its wait for a place. */
  deadlineMs: number;
  signal?: AbortSignal | undefined;
  /** Names a plugin's programs need beyond the shared list. */
  env?: readonly string[];
}

export interface CommandResult {
  stdout: string;
  stderr: string;
  /** Null when a signal ended the command, which includes a stop at the output cap. */
  exitCode: number | null;
  /** True when stdout reached MAX_OUTPUT_BYTES and the command was stopped there. */
  truncated: boolean;
}

/** Decode without the replacement character a cut-off multi-byte character would leave at the end. */
function decode(chunks: Buffer[], truncated: boolean): string {
  const decoder = new TextDecoder('utf-8');
  return decoder.decode(Buffer.concat(chunks), { stream: truncated });
}

/**
 * Run one program, without a shell.
 *
 * Resolves with whatever the program returned, a non-zero exit included. Rejects when the program
 * cannot start, passes its deadline, or its caller cancels.
 */
export async function runCommand(command: string, args: string[], options: RunOptions): Promise<CommandResult> {
  await enterGate(options.signal);
  try {
    return await runNow(command, args, options);
  } finally {
    leaveGate();
  }
}

function runNow(command: string, args: string[], options: RunOptions): Promise<CommandResult> {
  const { signal, deadlineMs } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: childEnvironment(options.env),
    });

    // First of all, because a program that cannot start (no file descriptors left, for one) reports
    // it as an event, has no output streams, and would end the server if nothing listened.
    child.on('error', (error: Error) => settle(null, stopReason ?? error));

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let stopReason: Error | null = null;
    let stopping = false;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const settle = (exitCode: number | null, failure: Error | null): void => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (failure) {
        reject(Object.assign(failure, { commandStderr: decode(stderr, true) }));
        return;
      }
      resolve({ stdout: decode(stdout, truncated), stderr: decode(stderr, true), exitCode, truncated });
    };

    const stop = (reason: Error | null): void => {
      if (stopping || settled) return;
      stopping = true;
      stopReason = reason;
      child.kill('SIGTERM');
      timers.push(
        setTimeout(() => {
          child.kill('SIGKILL');
          timers.push(
            setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
              settle(null, stopReason);
            }, SETTLE_GRACE_MS),
          );
        }, KILL_GRACE_MS),
      );
    };
    const onAbort = (): void => stop(abortError());

    timers.push(
      setTimeout(
        () =>
          stop(new CommandDeadlineError(`${command} did not finish within ${Math.round(deadlineMs / 1000)} seconds`)),
        deadlineMs,
      ),
    );
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer) => {
      // What comes after the cap is dropped whole: even an empty part of a chunk keeps all of it in memory.
      if (truncated) return;
      const room = MAX_OUTPUT_BYTES - stdoutBytes;
      stdout.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      stdoutBytes += Math.min(chunk.length, room);
      if (chunk.length > room) {
        truncated = true;
        stop(null);
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const room = MAX_STDERR_BYTES - stderrBytes;
      if (room <= 0) return;
      stderr.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      stderrBytes += Math.min(chunk.length, room);
    });
    child.on('close', (code: number | null) => settle(code, stopReason));
  });
}

/** Run `work` over `items`, at most `limit` at a time, keeping the order. The first failure ends it. */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index] as T, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The abort signal of the SDK's request context, when the host passed one. */
export function signalFrom(extra: unknown): AbortSignal | undefined {
  const signal = (extra as { signal?: unknown } | null | undefined)?.signal;
  return signal instanceof AbortSignal ? signal : undefined;
}
