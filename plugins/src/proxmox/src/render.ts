// Markdown renderers for the proxmox tools.
//
// Every handler used to pass JSON.stringify(result) as its markdownText argument, which made
// response_format decorative for this entire plugin: markdown and json both returned JSON, one
// of them with a heading line on top. These build actual tables.
//
// DEFENSIVE BY DESIGN. This plugin is a pass-through — it never declared per-field types, and
// that is precisely why it survived the Proxmox 8 to 9 upgrade untouched. Rendering introduces
// the first field-level coupling in the plugin, so every accessor here tolerates an absent or
// unexpected value and falls back to a dash rather than printing undefined or throwing. A future
// Proxmox release that renames a column should degrade one cell, not break the tool.
//
// Note for anyone editing comments in this file: plugins/scripts/build-blessed-plugins.js scans
// the COMPILED output for module specifiers with a regex that does not skip comments, so a
// quoted phrase in a comment here is read as a dependency and the bundle fails to build. Keep
// prose unquoted.

type Row = Record<string, unknown>;

const DASH = '—';

function asRows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRow) : [];
}

function isRow(value: unknown): value is Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The value as an object, or an empty one when the server answered with something else. */
function asRow(value: unknown): Row {
  return isRow(value) ? value : {};
}

/** The longest text one cell shows. The json format has all of it. */
const MAX_CELL = 500;

// Escapes a value for a GFM table cell. Backslashes go first: a pipe alone keeps the cell intact,
// but a backslash already in the value would then pair with the escape and be dropped from the
// rendered cell, so a value of a\|b displayed as a|b. Checked against cmark-gfm and markdown-it.
// A line break would end the row, and what follows it could pass for another one. An opening bracket
// would start a link or an image, and a less-than sign HTML.
function cell(value: string): string {
  // eslint-disable-next-line no-control-regex -- removing them is the purpose
  const flat = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ');
  const text = flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL)}…` : flat;
  return text.replace(/[\\|<[]/g, '\\$&');
}

function str(value: unknown): string {
  if (value === undefined || value === null || value === '') {
    return DASH;
  }
  // A nested value must not become the literal text [object Object]. Proxmox returns objects in
  // places a scalar is expected (node status embeds memory and rootfs; guest config is an open
  // bag), and String() on those is worse than useless to an operator.
  if (typeof value === 'object') {
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      return DASH; // circular or otherwise unserialisable
    }
    if (!json) {
      return DASH;
    }
    const compact = json.length > 120 ? `${json.slice(0, 117)}…` : json;
    return cell(compact);
  }
  // Escape pipes so a value containing one cannot break the table it sits in.
  return cell(String(value));
}

/** Proxmox reports sizes in bytes; render them at human scale without a dependency. */
export function formatBytes(value: unknown): string {
  const bytes = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) {
    return DASH;
  }
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? size : size.toFixed(size >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** Proxmox cpu is a load fraction (0..1), not a percentage. */
export function formatPercent(value: unknown): string {
  const fraction = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(fraction) ? `${(fraction * 100).toFixed(1)}%` : DASH;
}

export function formatUptime(value: unknown): string {
  const seconds = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return DASH;
  }
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function usage(used: unknown, total: unknown): string {
  const u = Number(used);
  const t = Number(total);
  if (!Number.isFinite(u) || !Number.isFinite(t) || t <= 0) {
    return formatBytes(used);
  }
  return `${formatBytes(u)} / ${formatBytes(t)} (${((u / t) * 100).toFixed(0)}%)`;
}

function table(headers: string[], rows: string[][], emptyNote: string): string {
  if (rows.length === 0) {
    return `_${emptyNote}_`;
  }
  return [
    `| ${headers.join(' | ')} |`,
    `|${headers.map(() => '---').join('|')}|`,
    ...rows.map((cells) => `| ${cells.join(' | ')} |`),
  ].join('\n');
}

export function renderNodes(data: unknown): string {
  const rows = asRows(data);
  const body = table(
    ['Node', 'Status', 'CPU', 'Cores', 'Memory', 'Disk', 'Uptime'],
    rows.map((n) => [
      str(n.node),
      str(n.status),
      formatPercent(n.cpu),
      str(n.maxcpu),
      usage(n.mem, n.maxmem),
      usage(n.disk, n.maxdisk),
      formatUptime(n.uptime),
    ]),
    'No nodes returned.',
  );
  const online = rows.filter((n) => n.status === 'online').length;
  return `## Proxmox Cluster Nodes (${rows.length}, ${online} online)\n\n${body}`;
}

export function renderNodeStatus(data: unknown, node: string): string {
  const s = asRow(data);
  const memory = asRow(s.memory);
  const rootfs = asRow(s.rootfs);
  const cpuinfo = asRow(s.cpuinfo);
  const loadavg = Array.isArray(s.loadavg) ? (s.loadavg as unknown[]).map(str).join(', ') : DASH;

  return [
    `## Node: ${node}`,
    '',
    `- PVE version: **${str(s.pveversion)}**`,
    `- Kernel: ${str(s.kversion ?? s['current-kernel'])}`,
    `- CPU: ${formatPercent(s.cpu)} of ${str(cpuinfo.cpus)} core(s)${cpuinfo.model ? ` — ${str(cpuinfo.model)}` : ''}`,
    `- Load average: ${loadavg}`,
    `- Memory: ${usage(memory.used, memory.total)}`,
    `- Root FS: ${usage(rootfs.used, rootfs.total)}`,
    `- Uptime: ${formatUptime(s.uptime)}`,
  ].join('\n');
}

/** qemu and lxc list entries share the columns that matter, so one renderer covers both. */
export function renderGuestList(data: unknown, node: string, kind: 'VM' | 'Container'): string {
  const rows = asRows(data);
  const body = table(
    ['VMID', 'Name', 'Status', 'CPU', 'Memory', 'Disk', 'Uptime'],
    rows.map((g) => [
      str(g.vmid),
      str(g.name),
      str(g.status),
      formatPercent(g.cpu),
      usage(g.mem, g.maxmem),
      usage(g.disk, g.maxdisk),
      formatUptime(g.uptime),
    ]),
    `No ${kind.toLowerCase()}s on this node.`,
  );
  const running = rows.filter((g) => g.status === 'running').length;
  return `## ${kind}s on ${node} (${rows.length}, ${running} running)\n\n${body}`;
}

/**
 * Guest config is an open-ended key/value bag whose keys vary per guest (net0, net1, scsi0,
 * unused3...). Rendering it as a table of whatever came back beats guessing at a fixed schema.
 */
export function renderGuestConfig(data: unknown, node: string, vmid: string, kind: 'VM' | 'Container'): string {
  const config = asRow(data);
  const keys = Object.keys(config).sort();
  const named = config.name ?? config.hostname;
  const heading = `## ${kind} ${vmid} on ${node}${named ? ` — ${str(named)}` : ''}`;
  const body = table(
    ['Setting', 'Value'],
    keys.filter((key) => key !== 'digest').map((key) => [`\`${cell(key).replace(/`/g, "'")}\``, str(config[key])]),
    'No configuration returned.',
  );
  return `${heading}\n\n${body}`;
}

export function renderStorage(data: unknown, node: string): string {
  const rows = asRows(data);
  const body = table(
    ['Storage', 'Type', 'Status', 'Used', 'Available', 'Content', 'Shared'],
    rows.map((s) => [
      str(s.storage),
      str(s.type),
      s.active === 1 || s.active === true ? 'active' : 'inactive',
      usage(s.used, s.total),
      formatBytes(s.avail),
      str(s.content),
      s.shared === 1 || s.shared === true ? 'yes' : 'no',
    ]),
    'No storage returned.',
  );
  return `## Storage on ${node} (${rows.length})\n\n${body}`;
}

export function renderNetworks(data: unknown, node: string): string {
  const rows = asRows(data);
  const body = table(
    ['Interface', 'Type', 'Active', 'Address', 'CIDR', 'Gateway', 'Autostart'],
    rows.map((n) => [
      str(n.iface),
      str(n.type),
      n.active === 1 || n.active === true ? 'yes' : 'no',
      str(n.address),
      str(n.cidr),
      str(n.gateway),
      n.autostart === 1 || n.autostart === true ? 'yes' : 'no',
    ]),
    'No interfaces returned.',
  );
  return `## Network on ${node} (${rows.length})\n\n${body}`;
}

export function renderClusterResources(data: unknown): string {
  const rows = asRows(data);
  const counts = new Map<string, number>();
  for (const r of rows) {
    const type = String(r.type ?? 'unknown');
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  const summary = table(
    ['Type', 'Count'],
    [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([type, count]) => [str(type), String(count)]),
    'No resources returned.',
  );

  // Guests are what an operator is usually looking for, so break them out rather than making
  // them pick the rows out of a type column.
  const guests = rows.filter((r) => r.type === 'qemu' || r.type === 'lxc');
  const guestTable = table(
    ['VMID', 'Name', 'Type', 'Node', 'Status', 'CPU', 'Memory'],
    guests.map((g) => [
      str(g.vmid),
      str(g.name),
      str(g.type),
      str(g.node),
      str(g.status),
      formatPercent(g.cpu),
      usage(g.mem, g.maxmem),
    ]),
    'No guests returned.',
  );

  return `## Proxmox Cluster Resources (${rows.length})\n\n${summary}\n\n### Guests (${guests.length})\n\n${guestTable}`;
}

export function renderMetrics(data: unknown, node: string, vmid?: string): string {
  const m = asRow(data);
  const target = vmid ? `VM ${vmid} on ${node}` : `node ${node}`;

  // A node reports memory as a nested object; a guest reports flat mem/maxmem.
  const memory = asRow(m.memory);
  const memUsed = memory.used ?? m.mem;
  const memTotal = memory.total ?? m.maxmem;

  const lines = [
    `## Metrics for ${target}`,
    '',
    `- Status: **${str(m.status ?? m.qmpstatus)}**`,
    `- CPU: ${formatPercent(m.cpu)}${m.cpus ? ` of ${str(m.cpus)} core(s)` : ''}`,
    `- Memory: ${usage(memUsed, memTotal)}`,
    `- Uptime: ${formatUptime(m.uptime)}`,
  ];
  if (m.netin !== undefined || m.netout !== undefined) {
    lines.push(`- Network: in ${formatBytes(m.netin)}, out ${formatBytes(m.netout)}`);
  }
  if (m.diskread !== undefined || m.diskwrite !== undefined) {
    lines.push(`- Disk I/O: read ${formatBytes(m.diskread)}, write ${formatBytes(m.diskwrite)}`);
  }
  return lines.join('\n');
}
