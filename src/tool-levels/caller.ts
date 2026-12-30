import { AsyncLocalStorage } from 'node:async_hooks';

import type { TransportMode } from '../types';
import { DEFAULT_TOOL_LEVEL_SETTINGS, type ToolLevel, type ToolLevelSettings } from './levels';

/** What a caller may do, and what decided it. */
export interface CallerLevel {
  /** Null refuses every tool. */
  level: ToolLevel | null;
  decidedBy: 'token' | 'http' | 'amqp' | 'stdio' | 'nothing';
}

/** Asked at every call, never once per session: one session's requests can carry different tokens. */
export type CallerLevelSource = () => CallerLevel;

const NOTHING: CallerLevel = { level: null, decidedBy: 'nothing' };

const httpCaller = new AsyncLocalStorage<CallerLevel>();

/** Serve one HTTP request as this caller. The tool calls in it are checked against `caller`. */
export function runAsHttpCaller<T>(caller: CallerLevel, serve: () => T): T {
  return httpCaller.run(caller, serve);
}

let settings: ToolLevelSettings = DEFAULT_TOOL_LEVEL_SETTINGS;

/** Called once at start, before a transport opens. */
export function configureToolLevels(next: ToolLevelSettings | undefined): void {
  settings = next ?? DEFAULT_TOOL_LEVEL_SETTINGS;
}

/**
 * Where a session server on this transport gets its callers' levels, or null when levels are off. A
 * server created without naming its transport can call nothing.
 */
export function callerLevelSourceFor(transport: TransportMode | undefined): CallerLevelSource | null {
  if (!settings.enforced) {
    return null;
  }
  const { amqp } = settings;
  switch (transport) {
    case 'stdio':
      // The person at the machine, who started this process.
      return () => ({ level: 'manage', decidedBy: 'stdio' });
    case 'amqp':
      return () => ({ level: amqp, decidedBy: 'amqp' });
    case 'http':
      return () => httpCaller.getStore() ?? NOTHING;
    default:
      return () => NOTHING;
  }
}
