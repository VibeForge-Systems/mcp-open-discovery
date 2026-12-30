/**
 * WHICH CAPABILITIES THE HOST REGISTERS ON THE SANDBOX CHILD'S WORD.
 *
 * The child answers `sandbox/activate` with a list of capabilities, and every session is then served
 * that list. So the host decides beforehand what the list may contain, from two things the child cannot
 * change: the plugin's verified manifest and the operator's configuration. An answer outside it fails
 * the activation; nothing of it is registered.
 */

import { loadBridgeConfig } from '../../plugins/src/openapi-bridge/src/config';
import type { PluginManifestV2 } from '../types';
import { hasUnsafeText, logText } from '../utils/log-text';
import {
  SANDBOX_MAX_NAME_LENGTH,
  SANDBOX_MAX_SCHEMA_BYTES,
  SANDBOX_MAX_TEMPLATE_EXPRESSIONS,
  jsonExceeds,
} from './limits';
import type { SandboxCapabilityAdvertisement, SandboxCapabilityKind } from './protocol';

/** The child's answer to an activation is not one the host accepts. */
export class SandboxAdvertisementError extends Error {
  readonly code = 'ERR_SANDBOX_ADVERTISEMENT_REFUSED';

  constructor(pluginId: string, reason: string) {
    super(`The sandbox child's answer for plugin '${pluginId}' was refused: ${reason}`);
    this.name = 'SandboxAdvertisementError';
  }
}

export interface CapabilityNames {
  tools: ReadonlySet<string>;
  resources: ReadonlySet<string>;
  prompts: ReadonlySet<string>;
}

/** What one plugin may advertise. */
export interface SandboxCapabilityPolicy {
  /** The names its manifest declares. */
  declared: CapabilityNames;
  /** Whether the operator's configuration makes the plugin generate a tool of this name. */
  allowsDynamicTool: (name: string) => boolean;
  /** Names that the manifests of the other installed plugins declare. */
  declaredByOthers: CapabilityNames;
}

/** The characters the MCP specification allows in a tool name. */
const TOOL_NAME = /^[A-Za-z0-9_.-]+$/;
/** The server's own tool prefixes, which openapi-bridge never generates (its RESERVED_NAME). */
const RESERVED_TOOL_NAME = /^_*(mcp_od|openapi_bridge)(_|$)/;

function nameSet(entries: ReadonlyArray<string | { name: string }> | undefined): Set<string> {
  return new Set((entries ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.name)));
}

export function declaredCapabilities(manifests: readonly PluginManifestV2[]): CapabilityNames {
  const union = (pick: (manifest: PluginManifestV2) => ReadonlySet<string>): Set<string> =>
    new Set(manifests.flatMap((manifest) => [...pick(manifest)]));
  return {
    tools: union((manifest) => nameSet(manifest.capabilities?.tools)),
    resources: union((manifest) => nameSet(manifest.capabilities?.resources)),
    prompts: union((manifest) => nameSet(manifest.capabilities?.prompts)),
  };
}

/**
 * Longest `_<n>` that openapi-bridge puts after a name that is taken. The number replaces the end of a
 * name that is at its cap, so this much of a prefix that long is not certain to survive.
 */
const MAX_NUMBER_SUFFIX = 6;

/**
 * The tool names openapi-bridge can generate from this configuration: per specification, its
 * `toolPrefix` or `apiId` spelled the way the plugin spells it, and at most `nameCap` characters.
 * Follows `registerSpecTools` in plugins/src/openapi-bridge/src/tool-factory.ts;
 * testing/test_sandbox_advertisement_policy.js runs that function against this rule.
 */
function bridgeToolRule(): (name: string) => boolean {
  const rules = loadBridgeConfig().specs.map((spec) => {
    const cap = spec.nameCap ?? 64;
    const prefix = `${spec.toolPrefix ?? spec.apiId}_`.toLowerCase().replace(/[^a-z0-9]+/g, '_');
    return { cap, stem: prefix.slice(0, Math.max(1, cap - MAX_NUMBER_SUFFIX)) };
  });
  return (name) =>
    /^[a-z0-9_]+$/.test(name) &&
    !RESERVED_TOOL_NAME.test(name) &&
    rules.some(({ cap, stem }) => name.length <= cap && name.startsWith(stem));
}

/** Built-in plugins whose tool names come from configuration, each with the rule for them. */
const DYNAMIC_TOOL_RULES: ReadonlyMap<string, () => (name: string) => boolean> = new Map([
  ['openapi-bridge', bridgeToolRule],
]);

export function capabilityPolicyFor(
  manifest: PluginManifestV2,
  otherManifests: readonly PluginManifestV2[],
): SandboxCapabilityPolicy {
  return {
    declared: declaredCapabilities([manifest]),
    allowsDynamicTool: DYNAMIC_TOOL_RULES.get(manifest.name)?.() ?? (() => false),
    declaredByOthers: declaredCapabilities(otherManifests),
  };
}

/**
 * Why a resource template is not one the host will match requests against, or null.
 *
 * The SDK turns a template into a regular expression and runs it, on the host's only thread, against the
 * URI of every `resources/read`. An expression matches up to the next slash, so the match stays cheap
 * while a slash separates the expressions. Each place where the end of one is ambiguous multiplies the
 * work by the length of the URI, so one such place is accepted and no more.
 */
function templateProblem(template: string): string | null {
  const expressions = [...template.matchAll(/\{([^}]*)\}/g)];
  if (expressions.length > SANDBOX_MAX_TEMPLATE_EXPRESSIONS) {
    return `it has more than ${SANDBOX_MAX_TEMPLATE_EXPRESSIONS} expressions`;
  }
  let ambiguous = 0;
  let previousEnd: number | null = null;
  for (const expression of expressions) {
    const operator = expression[1]!.charAt(0);
    if (operator === '+' || operator === '#') {
      ambiguous += 1;
    }
    if (previousEnd !== null && operator !== '/' && !template.slice(previousEnd, expression.index).includes('/')) {
      ambiguous += 1;
    }
    previousEnd = expression.index + expression[0].length;
  }
  return ambiguous > 1 ? 'its expressions are not separated by slashes' : null;
}

/** Throws a SandboxAdvertisementError unless every advertised capability may be registered. */
export function assertAdvertisementAllowed(
  pluginId: string,
  capabilities: SandboxCapabilityAdvertisement,
  policy: SandboxCapabilityPolicy | undefined,
): void {
  const refuse = (reason: string): never => {
    throw new SandboxAdvertisementError(pluginId, reason);
  };

  const checkName = (kind: SandboxCapabilityKind, name: string): void => {
    const shown = `${kind} name '${logText(name, 80)}'`;
    if (name === '' || name.length > SANDBOX_MAX_NAME_LENGTH || hasUnsafeText(name)) {
      refuse(`${shown} is empty, too long or has characters that a name cannot have`);
    }
    if (kind === 'tool' && !TOOL_NAME.test(name)) {
      refuse(`${shown} has characters that a tool name cannot have`);
    }
    // The SDK keeps capabilities in plain objects, where these names mean something already.
    if (name in Object.prototype || name === 'prototype') {
      refuse(`${shown} is reserved`);
    }
    if (!policy) {
      return;
    }
    const key = `${kind}s` as const;
    if (policy.declared[key].has(name)) {
      return;
    }
    if (policy.declaredByOthers[key].has(name)) {
      refuse(`${shown} is declared by another plugin`);
    }
    if (kind !== 'tool' || !policy.allowsDynamicTool(name)) {
      refuse(`${shown} is not in the plugin's manifest`);
    }
  };

  const checkSize = (kind: SandboxCapabilityKind, name: string, what: string, value: unknown): void => {
    if (value !== undefined && jsonExceeds(value, SANDBOX_MAX_SCHEMA_BYTES)) {
      refuse(`the ${what} of ${kind} '${name}' is larger than ${SANDBOX_MAX_SCHEMA_BYTES} bytes`);
    }
  };

  for (const tool of capabilities.tools) {
    checkName('tool', tool.name);
    checkSize('tool', tool.name, 'input schema', tool.inputSchema);
    checkSize('tool', tool.name, 'output schema', tool.outputSchema);
    checkSize('tool', tool.name, 'annotations', tool.annotations);
  }
  for (const resource of capabilities.resources) {
    checkName('resource', resource.name);
    checkSize('resource', resource.name, 'metadata', resource.metadata);
    const problem = resource.uriTemplate === undefined ? null : templateProblem(resource.uriTemplate);
    if (problem) {
      refuse(`the URI template of resource '${resource.name}' cannot be served: ${problem}`);
    }
  }
  for (const prompt of capabilities.prompts) {
    checkName('prompt', prompt.name);
    checkSize('prompt', prompt.name, 'arguments schema', prompt.argsSchema);
  }
}
