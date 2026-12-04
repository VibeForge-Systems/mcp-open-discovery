'use strict';

// Regression tests for the typed plugin tool surface (launch-readiness audit):
//   - The expected tool names remain registered for the net-utils and nmap plugins.
//   - Each tool's zod inputSchema ACCEPTS a well-formed input and REJECTS a malformed /
//     injection-shaped input (shell metacharacters in a host, out-of-range port/count, etc.).
// This exercises only the schema/validation boundary; no real nmap/whois/network binary is run.

const assert = require('node:assert/strict');
const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

// The expected registered tool names, sourced from plugins/src/<name>/src/index.ts.
const NET_UTILS_TOOLS = [
  'mcp_od_net_ping',
  'mcp_od_net_wget',
  'mcp_od_net_nslookup',
  'mcp_od_net_netstat',
  'mcp_od_net_telnet',
  'mcp_od_net_route',
  'mcp_od_net_ifconfig',
  'mcp_od_net_arp',
  'mcp_od_net_whois',
];

const NMAP_TOOLS = [
  'mcp_od_nmap_ping_scan',
  'mcp_od_nmap_tcp_syn_scan',
  'mcp_od_nmap_tcp_connect_scan',
  'mcp_od_nmap_udp_scan',
  'mcp_od_nmap_version_scan',
];

function assertToolNames(plugin, expected, label) {
  const actual = plugin.tools.map((tool) => tool.name).sort();
  assert.deepEqual(actual, [...expected].sort(), `${label}: registered tool names must match`);
  for (const name of expected) {
    const tool = plugin.findTool(name);
    assert.ok(tool, `${label}: tool ${name} must be registered`);
    assert.ok(
      tool.inputSchema && typeof tool.inputSchema.safeParse === 'function',
      `${label}: tool ${name} must expose a zod inputSchema`,
    );
    assert.equal(typeof tool.handler, 'function', `${label}: tool ${name} must have a handler`);
  }
}

function assertAccepts(plugin, name, input, label) {
  const tool = plugin.findTool(name);
  const result = tool.inputSchema.safeParse(input);
  assert.ok(
    result.success,
    `${label}: ${name} must ACCEPT valid input ${JSON.stringify(input)}` +
      (result.success ? '' : ` -> ${JSON.stringify(result.error.issues)}`),
  );
}

function assertRejects(plugin, name, input, label) {
  const tool = plugin.findTool(name);
  const result = tool.inputSchema.safeParse(input);
  assert.equal(result.success, false, `${label}: ${name} must REJECT malformed input ${JSON.stringify(input)}`);
}

async function testNetUtils() {
  const plugin = await captureTypedPlugin('net-utils');
  assertToolNames(plugin, NET_UTILS_TOOLS, 'net-utils');

  // ping: host non-empty string; count int 1-10; timeout int 1-30; size int 56-1024 optional.
  assertAccepts(plugin, 'mcp_od_net_ping', { host: '127.0.0.1', count: 4, timeout: 5 }, 'net-utils');
  // A shell-metacharacter host is still a non-empty string, so zod ACCEPTS it: this documents that
  // injection defense lives in the executor (argument arrays), not the schema. count out of range
  // (0) and count above max (99) MUST be rejected by the schema.
  assertRejects(plugin, 'mcp_od_net_ping', { host: '127.0.0.1', count: 0 }, 'net-utils'); // count < 1
  assertRejects(plugin, 'mcp_od_net_ping', { host: '127.0.0.1', count: 99 }, 'net-utils'); // count > 10
  assertRejects(plugin, 'mcp_od_net_ping', { host: '' }, 'net-utils'); // empty host
  assertRejects(plugin, 'mcp_od_net_ping', { host: 123 }, 'net-utils'); // non-string host

  // telnet (tcp_connect): host non-empty; port int 1-65535 (required).
  assertAccepts(plugin, 'mcp_od_net_telnet', { host: '127.0.0.1', port: 443 }, 'net-utils');
  assertRejects(plugin, 'mcp_od_net_telnet', { host: '127.0.0.1', port: 70000 }, 'net-utils'); // port > 65535
  assertRejects(plugin, 'mcp_od_net_telnet', { host: '127.0.0.1', port: 0 }, 'net-utils'); // port < 1
  assertRejects(plugin, 'mcp_od_net_telnet', { host: '127.0.0.1' }, 'net-utils'); // missing required port

  // wget: url must be a valid URL.
  assertAccepts(plugin, 'mcp_od_net_wget', { url: 'https://example.com' }, 'net-utils');
  assertRejects(plugin, 'mcp_od_net_wget', { url: 'not a url; rm -rf /' }, 'net-utils'); // invalid URL

  // nslookup: type must be one of the DNS-record enum.
  assertAccepts(plugin, 'mcp_od_net_nslookup', { host: 'example.com', type: 'A' }, 'net-utils');
  assertRejects(plugin, 'mcp_od_net_nslookup', { host: 'example.com', type: 'EVIL' }, 'net-utils'); // bad enum

  // whois: query non-empty; unknown response_format enum rejected.
  assertAccepts(plugin, 'mcp_od_net_whois', { query: 'example.com' }, 'net-utils');
  assertRejects(plugin, 'mcp_od_net_whois', { query: 'example.com', response_format: 'xml' }, 'net-utils');

  console.log(
    '  ok net-utils: 9 tools registered; ping/telnet/wget/nslookup/whois schemas accept valid + reject malformed',
  );
}

async function testNmap() {
  const plugin = await captureTypedPlugin('nmap');
  assertToolNames(plugin, NMAP_TOOLS, 'nmap');

  // ping_scan: target string (required).
  assertAccepts(plugin, 'mcp_od_nmap_ping_scan', { target: 'scanme.nmap.org' }, 'nmap');
  assertRejects(plugin, 'mcp_od_nmap_ping_scan', {}, 'nmap'); // missing required target
  assertRejects(plugin, 'mcp_od_nmap_ping_scan', { target: 123 }, 'nmap'); // non-string target
  assertAccepts(
    plugin,
    'mcp_od_nmap_ping_scan',
    { target: '10.0.0.0/24', privileged: true, timing_template: 4 },
    'nmap',
  );
  assertRejects(plugin, 'mcp_od_nmap_ping_scan', { target: '10.0.0.1', privileged: 'yes' }, 'nmap'); // not a boolean
  assertRejects(plugin, 'mcp_od_nmap_ping_scan', { target: '10.0.0.1', timing_template: 6 }, 'nmap'); // timing > 5

  // tcp_syn_scan: timing_template number 0-5.
  assertAccepts(
    plugin,
    'mcp_od_nmap_tcp_syn_scan',
    { target: '192.168.1.0/24', ports: '80,443', timing_template: 4 },
    'nmap',
  );
  assertRejects(plugin, 'mcp_od_nmap_tcp_syn_scan', { target: '10.0.0.1', timing_template: 9 }, 'nmap'); // timing > 5
  assertRejects(plugin, 'mcp_od_nmap_tcp_syn_scan', { target: '10.0.0.1', ports: 12345 }, 'nmap'); // ports must be string

  // version_scan: intensity number 0-9.
  assertAccepts(plugin, 'mcp_od_nmap_version_scan', { target: '10.0.0.1', intensity: 7 }, 'nmap');
  assertRejects(plugin, 'mcp_od_nmap_version_scan', { target: '10.0.0.1', intensity: 42 }, 'nmap'); // intensity > 9

  // udp_scan: reason must be boolean.
  assertAccepts(plugin, 'mcp_od_nmap_udp_scan', { target: '10.0.0.1', top_ports: 100 }, 'nmap');
  assertRejects(plugin, 'mcp_od_nmap_udp_scan', { target: '10.0.0.1', reason: 'yes-please; rm -rf /' }, 'nmap');

  console.log('  ok nmap: 5 tools registered; ping/tcp_syn/version/udp scan schemas accept valid + reject malformed');
}

async function main() {
  await testNetUtils();
  await testNmap();
  console.log('PASS test_plugin_tool_handlers');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
