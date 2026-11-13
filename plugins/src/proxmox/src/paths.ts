/**
 * Proxmox API paths, built from parts.
 *
 * Two parts of these paths come from the caller, a node name and a VMID. Each is held to the format
 * the Proxmox VE API declares for it (pve-common, src/PVE/JSONSchema.pm):
 *
 *   pve-node  pve_verify_node_name: ^([a-zA-Z0-9]([a-zA-Z0-9\-]*[a-zA-Z0-9])?)\z
 *   pve-vmid  type integer, minimum 100, maximum 999_999_999; pve_verify_vmid: ^[1-9][0-9]{2,8}\z
 *
 * There are three layers, and each one holds without the others:
 *   1. The input schemas in types.ts apply the same patterns, so the SDK refuses a bad value before
 *      a handler runs.
 *   2. The builders below check the value again, for any caller, and percent-encode every segment.
 *   3. proxmoxApiRequest in client.ts refuses any endpoint that is not a canonical path under
 *      /api2/json (assertApiPath), before it reads a credential or opens a connection.
 *
 * The encoding in layer 2 is defence in depth. Layer 3 admits only letters, digits, hyphens and
 * underscores in a segment, which encodeURIComponent leaves as they are, so a segment that encoding
 * would change is refused before it reaches the network. That is deliberate. An endpoint that takes
 * another identifier needs both steps: a check of that identifier against its own Proxmox format,
 * and a deliberate widening of CANONICAL_API_PATH. A storage ID (pve-storage-id) may contain a dot,
 * for example, and a volume ID contains a colon and a slash.
 */

export const API_ROOT = '/api2/json';

/** pve-node. Without the m flag, JavaScript's $ matches only at the very end, as Perl's \z does. */
export const PVE_NODE_NAME_PATTERN = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?$/;

/**
 * A node name is the host's name, and a DNS label is at most 63 characters (RFC 1035). Proxmox's
 * own pattern sets no length; this bound keeps an oversized value out of every path and message.
 */
export const PVE_NODE_NAME_MAX_LENGTH = 63;

/** pve-vmid: 100 to 999999999 in decimal digits, with no sign, no leading zero and nothing else. */
export const PVE_VMID_PATTERN = /^[1-9][0-9]{2,8}$/;

export const NODE_NAME_RULE =
  'a Proxmox node name: letters, digits and hyphens, not starting or ending with a hyphen, at most 63 characters';

export const VMID_RULE = 'a Proxmox VMID: an integer from 100 to 999999999, written in decimal digits';

/**
 * A canonical endpoint: /api2/json, then one or more segments of letters, digits, hyphens and
 * underscores. Every path this plugin requests has that shape. It leaves no room for a query, a
 * fragment, a dot segment, a backslash or a percent-encoded byte, so the URL parser cannot resolve
 * the path to anything other than what was written.
 */
const CANONICAL_API_PATH = /^\/api2\/json(?:\/[A-Za-z0-9_-]+)+$/;

/** The value as a refusal quotes it: strings bounded and JSON-escaped, anything else by type. */
function describeValue(value: unknown): string {
  if (typeof value === 'string') {
    return JSON.stringify(value.length > 64 ? `${value.slice(0, 64)}…` : value);
  }
  if (value === null) {
    return 'null';
  }
  return Array.isArray(value) ? 'an array' : `a value of type ${typeof value}`;
}

/** The node name, checked against pve-node. Throws a message naming the field otherwise. */
export function pveNodeName(value: unknown): string {
  if (typeof value === 'string' && value.length <= PVE_NODE_NAME_MAX_LENGTH && PVE_NODE_NAME_PATTERN.test(value)) {
    return value;
  }
  throw new Error(`node must be ${NODE_NAME_RULE}; got ${describeValue(value)}.`);
}

/** The VMID, checked against pve-vmid. These tools take it as a string, as the schemas declare. */
export function pveVmid(value: unknown): string {
  if (typeof value === 'string' && PVE_VMID_PATTERN.test(value)) {
    return value;
  }
  throw new Error(`vmid must be ${VMID_RULE}; got ${describeValue(value)}.`);
}

/** /api2/json/<segment>/..., with every segment percent-encoded. */
export function apiPath(...segments: string[]): string {
  return `${API_ROOT}/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`;
}

/** /api2/json/nodes/<node>/... */
export function nodeApiPath(node: unknown, ...rest: string[]): string {
  return apiPath('nodes', pveNodeName(node), ...rest);
}

export type GuestKind = 'qemu' | 'lxc';

/** /api2/json/nodes/<node>/<qemu|lxc>/<vmid>/... */
export function guestApiPath(node: unknown, kind: GuestKind, vmid: unknown, ...rest: string[]): string {
  return apiPath('nodes', pveNodeName(node), kind, pveVmid(vmid), ...rest);
}

/** The endpoint, if it is a canonical API path. Every request passes through this check. */
export function assertApiPath(endpoint: unknown): string {
  if (typeof endpoint === 'string' && CANONICAL_API_PATH.test(endpoint)) {
    return endpoint;
  }
  throw new Error(
    `Refusing to request ${describeValue(endpoint)}: it is not a Proxmox API path. Expected ${API_ROOT} ` +
      `followed by segments of letters, digits, hyphens and underscores, with no query, fragment, ` +
      `dot segment or percent-encoding.`,
  );
}
