'use strict';

// Regression tests for the ABSENT-vs-NEGATIVE distinction in the SNMP interface status fields.
//
// THE DEFECT THESE PIN. mcp_od_snmp_interface_discovery and mcp_od_snmp_system_health used to
// derive interface status with `value === '1' ? 'up' : 'down'`. snmpget exits 0 — so nothing
// throws — when the agent answers noSuchInstance, when stdout is empty, and when an index the
// ifIndex walk returned simply has no ifAdminStatus/ifOperStatus. In every one of those the
// else-branch published the string 'down': a definite claim about the device manufactured out of
// our own missing data, indistinguishable downstream from a real reading. This server feeds a
// CMDB, so that is undetectable after the fact.
//
// The same expression carried a second falsehood: IF-MIB ifOperStatus is an enumeration 1..7, so
// dormant(5)/notPresent(6)/lowerLayerDown(7) were all flattened onto 'down' — and because
// buildSnmpArgs passes no -On/-Oe, a host with IF-MIB loaded prints `INTEGER: up(1)`, which is not
// '1', so genuinely UP ports were reported down too.
//
// These tests drive the REAL registered handlers captured from the compiled plugin. The only thing
// stubbed is child_process: no snmpget, no docker, no network, no device. Every OID, address and
// MAC below is synthetic — RFC 5737 documentation address space and the RFC 7042 documentation MAC
// range.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const childProcess = require('node:child_process');

const HOST = '192.0.2.10'; // RFC 5737 TEST-NET-1, reserved for documentation.
const DOC_MAC = '00:00:5e:00:53:01'; // RFC 7042 documentation MAC range.

const IF_INDEX_WALK_OID = '1.3.6.1.2.1.2.2.1.1';

// Synthetic Net-SNMP stdout, one line per OID. A walk returns every line under the OID it asks for.
// A key that is absent from this map stands for "the agent returned nothing at all for this row",
// which is absence case (1). Both the bare `INTEGER: 1` form and the MIB-resolved `INTEGER: up(1)`
// form are represented, so the decoder is held to both.
const SNMP_STDOUT = {
  // ifIndex walk: five interfaces.
  [IF_INDEX_WALK_OID]: [
    '.1.3.6.1.2.1.2.2.1.1.1 = INTEGER: 1',
    '.1.3.6.1.2.1.2.2.1.1.2 = INTEGER: 2',
    '.1.3.6.1.2.1.2.2.1.1.3 = INTEGER: 3',
    '.1.3.6.1.2.1.2.2.1.1.4 = INTEGER: 4',
    '.1.3.6.1.2.1.2.2.1.1.5 = INTEGER: 5',
  ].join('\n'),

  // --- if 1: an ordinary reading. admin up(1) bare, oper down(2) bare. -------------------------
  '1.3.6.1.2.1.2.2.1.2.1': '.1.3.6.1.2.1.2.2.1.2.1 = STRING: if-a',
  '1.3.6.1.2.1.2.2.1.3.1': '.1.3.6.1.2.1.2.2.1.3.1 = INTEGER: 6',
  '1.3.6.1.2.1.2.2.1.5.1': '.1.3.6.1.2.1.2.2.1.5.1 = Gauge32: 1000000000',
  '1.3.6.1.2.1.2.2.1.6.1': `.1.3.6.1.2.1.2.2.1.6.1 = STRING: ${DOC_MAC}`,
  '1.3.6.1.2.1.2.2.1.7.1': '.1.3.6.1.2.1.2.2.1.7.1 = INTEGER: 1',
  '1.3.6.1.2.1.2.2.1.8.1': '.1.3.6.1.2.1.2.2.1.8.1 = INTEGER: 2',

  // --- if 2: ABSENCE. admin => empty stdout (no key below). oper => noSuchInstance prose. ------
  '1.3.6.1.2.1.2.2.1.2.2': '.1.3.6.1.2.1.2.2.1.2.2 = STRING: if-b',
  // 1.3.6.1.2.1.2.2.1.7.2 deliberately absent -> stub emits '' and exits 0.
  '1.3.6.1.2.1.2.2.1.8.2': '.1.3.6.1.2.1.2.2.1.8.2 = No Such Instance currently exists at this OID',

  // --- if 3: MIB-resolved textual forms. admin up(1), oper dormant(5). -------------------------
  '1.3.6.1.2.1.2.2.1.2.3': '.1.3.6.1.2.1.2.2.1.2.3 = STRING: if-c',
  '1.3.6.1.2.1.2.2.1.7.3': '.1.3.6.1.2.1.2.2.1.7.3 = INTEGER: up(1)',
  '1.3.6.1.2.1.2.2.1.8.3': '.1.3.6.1.2.1.2.2.1.8.3 = INTEGER: dormant(5)',

  // --- if 4: bare enumeration codes outside {1,2}. admin down(2), oper notPresent(6). ----------
  '1.3.6.1.2.1.2.2.1.2.4': '.1.3.6.1.2.1.2.2.1.2.4 = STRING: if-d',
  '1.3.6.1.2.1.2.2.1.7.4': '.1.3.6.1.2.1.2.2.1.7.4 = INTEGER: 2',
  '1.3.6.1.2.1.2.2.1.8.4': '.1.3.6.1.2.1.2.2.1.8.4 = INTEGER: 6',

  // --- if 5: admin testing(3), oper lowerLayerDown(7). -----------------------------------------
  '1.3.6.1.2.1.2.2.1.2.5': '.1.3.6.1.2.1.2.2.1.2.5 = STRING: if-e',
  '1.3.6.1.2.1.2.2.1.7.5': '.1.3.6.1.2.1.2.2.1.7.5 = INTEGER: 3',
  '1.3.6.1.2.1.2.2.1.8.5': '.1.3.6.1.2.1.2.2.1.8.5 = INTEGER: lowerLayerDown(7)',

  // Octet counters used only by the system-health tool.
  '1.3.6.1.2.1.2.2.1.10.1': '.1.3.6.1.2.1.2.2.1.10.1 = Counter32: 1234',
  '1.3.6.1.2.1.2.2.1.16.1': '.1.3.6.1.2.1.2.2.1.16.1 = Counter32: 5678',
};

// ---------------------------------------------------------------------------------------------
// child_process stub. Installed before the plugin is required. The compiled plugin calls
// `node_child_process_1.spawn(...)` / `.spawnSync(...)` through the cached module namespace, so
// replacing the properties on the cached builtin is what the tool actually sees.
// ---------------------------------------------------------------------------------------------
const spawnCalls = [];

function installChildProcessStub() {
  const realSpawn = childProcess.spawn;
  const realSpawnSync = childProcess.spawnSync;

  // executeSnmpCommand probes the environment before spawning: `which snmpget` (must succeed so it
  // takes the host-binary path) and `docker ps` (must find nothing so it does not shell into a
  // container). Both are answered here so the test never touches docker or the real filesystem.
  childProcess.spawnSync = (command) => {
    throw new Error(`${command} was run synchronously, which blocks every other session`);
  };

  childProcess.spawn = (command, args) => {
    const probe = command === 'which' || command === 'docker';
    if (!probe) {
      spawnCalls.push({ command, args });
    }
    const oid = args[args.length - 1].replace(/^\./, '');
    // Unknown OID -> empty stdout with exit code 0. That is the real net-snmp behaviour this bug
    // hides behind: success, no data.
    const stdout = probe
      ? ''
      : Object.keys(SNMP_STDOUT)
          .filter((key) => key === oid || key.startsWith(`${oid}.`))
          .map((key) => SNMP_STDOUT[key])
          .join('\n');

    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      if (stdout) {
        child.stdout.emit('data', Buffer.from(`${stdout}\n`));
      }
      child.emit('close', command === 'docker' ? 1 : 0);
    });
    return child;
  };

  return function restore() {
    childProcess.spawn = realSpawn;
    childProcess.spawnSync = realSpawnSync;
  };
}

// ---------------------------------------------------------------------------------------------

const { captureTypedPlugin } = require('./helpers/typed_plugin_harness');

async function callTool(plugin, name, input) {
  const tool = plugin.findTool(name);
  assert.ok(tool, `${name} must be registered`);
  const parsed = tool.inputSchema.parse(input); // same validation the server applies
  const response = await tool.handler(parsed);
  assert.equal(response.isError, undefined, `${name} must not have errored: ${response.content?.[0]?.text}`);
  assert.ok(response.structuredContent, `${name} with response_format json must carry structuredContent`);
  return response.structuredContent;
}

function byIndex(list, index) {
  const found = list.find((entry) => entry.index === index);
  assert.ok(found, `interface index ${index} must be present in the result`);
  return found;
}

async function testInterfaceDiscovery(plugin) {
  const result = await callTool(plugin, 'mcp_od_snmp_interface_discovery', {
    host: HOST,
    community: 'public',
    version: '2c',
    response_format: 'json',
  });

  const interfaces = result.interfaces;
  assert.ok(Array.isArray(interfaces), 'interfaces must be an array');
  assert.equal(interfaces.length, 5, 'all five walked ifIndex entries must be reported');

  // --- ABSENCE MUST NOT BECOME 'down'. The load-bearing assertions. --------------------------
  const absent = byIndex(interfaces, '2');
  assert.notEqual(
    absent.adminStatus,
    'down',
    'adminStatus that was never retrieved (empty snmpget stdout, exit 0) must NOT be reported as down',
  );
  assert.equal(
    absent.adminStatus,
    null,
    'an unretrieved adminStatus must be explicitly null, not a manufactured claim',
  );
  assert.notEqual(absent.operStatus, 'down', 'operStatus answered with noSuchInstance must NOT be reported as down');
  assert.equal(
    absent.operStatus,
    null,
    'a noSuchInstance operStatus must be explicitly null, not a manufactured claim',
  );
  assert.deepEqual(
    absent.statusUnavailable,
    ['adminStatus', 'operStatus'],
    'the record must NAME the status fields that could not be read',
  );

  // --- The enumeration must not be flattened onto up/down. -----------------------------------
  const dormant = byIndex(interfaces, '3');
  assert.equal(
    dormant.adminStatus,
    'up',
    "MIB-resolved 'up(1)' must decode to up; the old === '1' test called a healthy port down",
  );
  assert.equal(
    dormant.operStatus,
    'dormant',
    'dormant(5) is not down; flattening it loses a fact the CMDB cannot recover',
  );
  assert.equal(
    dormant.statusUnavailable,
    undefined,
    'a record with both statuses read must not carry statusUnavailable',
  );

  const notPresent = byIndex(interfaces, '4');
  assert.equal(notPresent.adminStatus, 'down', 'bare code 2 is a genuine administrative down');
  assert.equal(
    notPresent.operStatus,
    'notPresent',
    'notPresent(6) means no transceiver fitted, which is not the same claim as down',
  );

  const lowerLayer = byIndex(interfaces, '5');
  assert.equal(lowerLayer.adminStatus, 'testing', 'ifAdminStatus testing(3) must decode to testing');
  assert.equal(lowerLayer.operStatus, 'lowerLayerDown', 'lowerLayerDown(7) must keep its own label');

  // --- The ordinary reading still works, and unrelated fields are untouched. ------------------
  const ordinary = byIndex(interfaces, '1');
  assert.equal(ordinary.adminStatus, 'up', 'bare code 1 must still decode to up');
  assert.equal(ordinary.operStatus, 'down', 'bare code 2 must still decode to down');
  assert.equal(ordinary.name, 'if-a');
  assert.equal(ordinary.mac, DOC_MAC);
  assert.equal(ordinary.statusUnavailable, undefined);

  console.log(
    '  ok mcp_od_snmp_interface_discovery: absence stays null (never down); IF-MIB 1..7 decoded, not flattened',
  );
}

async function testSystemHealth(plugin) {
  const result = await callTool(plugin, 'mcp_od_snmp_system_health', {
    host: HOST,
    community: 'public',
    version: '2c',
    response_format: 'json',
  });

  const list = result.interfaces.list;
  assert.ok(Array.isArray(list), 'system health must return an interface list');

  // Same OID (ifOperStatus), same absence, same rule — this is the second call site.
  const absent = byIndex(list, '2');
  assert.notEqual(
    absent.status,
    'down',
    'system_health status answered with noSuchInstance must NOT be reported as down',
  );
  assert.equal(absent.status, null, 'an unretrieved status must be explicitly null');
  assert.deepEqual(absent.statusUnavailable, ['status'], 'system_health must NAME the status field it could not read');

  const notPresent = byIndex(list, '4');
  assert.equal(notPresent.status, 'notPresent', 'system_health must not flatten notPresent(6) onto down either');

  const ordinary = byIndex(list, '1');
  assert.equal(ordinary.status, 'down', 'a genuine down(2) reading must survive unchanged');
  assert.equal(ordinary.inOctets, '1234');
  assert.equal(ordinary.outOctets, '5678');

  console.log('  ok mcp_od_snmp_system_health: absence stays null (never down); notPresent(6) not flattened');
}

async function main() {
  const restore = installChildProcessStub();
  try {
    const plugin = await captureTypedPlugin('snmp');
    await testInterfaceDiscovery(plugin);
    await testSystemHealth(plugin);
    // Proves the stub was actually exercised rather than the tools short-circuiting somewhere.
    assert.ok(spawnCalls.length > 0, 'the stubbed snmp binaries must have been invoked');
    for (const call of spawnCalls) {
      assert.notEqual(call.command, 'docker', 'no test may shell into a container');
    }
  } finally {
    restore();
  }
  console.log('PASS test_snmp_status_absence');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
