import { parseScanTarget, type ScanTarget } from './net-target';

const MAX_TARGETS = 32;
export const MAX_TARGET_TEXT = 4096;

/**
 * The targets a caller wrote, separated by commas or spaces. Throws unless each of them is one.
 *
 * The input schema and the argument builder both call this, so neither relies on the other.
 */
export function parseTargets(target: string): ScanTarget[] {
  if (target.length > MAX_TARGET_TEXT) {
    throw new Error(`The targets are longer than ${MAX_TARGET_TEXT} characters`);
  }
  const texts = target.split(/[\s,]+/).filter(Boolean);
  if (texts.length === 0 || texts.length > MAX_TARGETS) {
    throw new Error(`Give 1 to ${MAX_TARGETS} targets, separated by commas or spaces`);
  }
  const targets = texts.map((text) => {
    const parsed = parseScanTarget(text);
    if (!parsed) {
      throw new Error(
        `Invalid target ${JSON.stringify(text.slice(0, 80))}: use an IP address, a CIDR block, ` +
          'an IPv4 range such as 192.168.1.10-20, or a hostname',
      );
    }
    return parsed;
  });
  if (new Set(targets.flatMap(({ family }) => family ?? [])).size > 1) {
    throw new Error('One scan takes IPv4 or IPv6 targets, not both');
  }
  return targets;
}
