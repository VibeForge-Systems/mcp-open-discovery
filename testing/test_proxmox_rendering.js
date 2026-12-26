'use strict';

// Regression tests for the proxmox plugin, written after a live diagnosis against a 6-node
// Proxmox VE 9.2.6 cluster.
//
// FIXTURES ARE SYNTHETIC BUT THE SHAPES ARE REAL. Every field name below was captured from that
// live cluster; every value was replaced. This repository is public, so no real hostname, IP,
// MAC, SSL fingerprint or VM name appears here — but a renamed or dropped field will still be
// caught, because the field names are the part that matters.
//
// What is guarded:
//   1. The renderers produce actual markdown. Every handler used to pass
//      JSON.stringify(result) as its markdownText, making response_format decorative for the
//      whole plugin — markdown and json both returned JSON.
//   2. They DEGRADE rather than break. This plugin is pass-through and declares no per-field
//      types, which is exactly why it survived the Proxmox 8 to 9 upgrade untouched. Rendering
//      is the first field-level coupling in it, so a future rename must cost one cell, not the
//      tool. Missing fields must never render as the text undefined, NaN, or throw.
//   3. realm / verify_ssl precedence: explicit field beats a marker in an old record's notes beats
//      the default. Only the loader of the store file reads such a marker.
//   4. A non-JSON Proxmox response names the path, status and body instead of surfacing a bare
//      Unexpected token o ... is not valid JSON.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The store loader reads DATA_DIR when it loads.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'od-proxmox-rendering-'));
process.env.DATA_DIR = dataDir;
process.on('exit', () => fs.rmSync(dataDir, { recursive: true, force: true }));

const DIST = path.join(__dirname, '..', 'plugins', 'src', 'proxmox', 'dist');
const r = require(path.join(DIST, 'render.js'));
const client = require(path.join(DIST, 'client.js'));

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`  ok ${label}`);
  } catch (error) {
    failures += 1;
    console.error(`  FAIL ${label}: ${error.message}`);
  }
}

// --- Fixtures: PVE 9.2 field names, synthetic values ------------------------------------------

const NODES = [
  {
    node: 'node-a',
    id: 'node/node-a',
    level: '',
    status: 'online',
    type: 'node',
    cpu: 0.0139576195914224,
    maxcpu: 8,
    mem: 5820997632,
    maxmem: 33539874816,
    disk: 13525012480,
    maxdisk: 70608257024,
    uptime: 68313,
    ssl_fingerprint: 'AA:BB',
  },
  {
    node: 'node-b',
    id: 'node/node-b',
    level: '',
    status: 'offline',
    type: 'node',
    cpu: 0,
    maxcpu: 4,
    mem: 0,
    maxmem: 16769937408,
    disk: 0,
    maxdisk: 70608257024,
    uptime: 0,
  },
];

const NODE_STATUS = {
  pveversion: 'pve-manager/9.2.6/7f8d010005bd72cb',
  kversion: 'Linux 7.0.14-8-pve',
  'current-kernel': { release: '7.0.14-8-pve' },
  cpu: 0.0212,
  cpuinfo: { cpus: 8, model: 'Synthetic CPU @ 3.00GHz' },
  loadavg: ['0.14', '0.20', '0.18'],
  memory: { total: 33539874816, used: 5820997632, free: 27718877184 },
  rootfs: { total: 70608257024, used: 13525012480 },
  uptime: 68313,
  ksm: { shared: 0 },
  idle: 0,
  'boot-info': { mode: 'efi' },
};

// qemu and lxc list entries share every column the table renders.
const GUESTS = [
  {
    vmid: 610,
    name: 'guest-one',
    status: 'running',
    cpu: 0.0241,
    cpus: 2,
    mem: 2147483648,
    maxmem: 4294967296,
    disk: 0,
    maxdisk: 34359738368,
    uptime: 68000,
    netin: 12345678,
    netout: 8765432,
    pid: 1234,
    memhost: 2200000000,
  },
  {
    vmid: 611,
    name: 'guest-two',
    status: 'stopped',
    cpu: 0,
    cpus: 1,
    mem: 0,
    maxmem: 2147483648,
    disk: 0,
    maxdisk: 17179869184,
    uptime: 0,
  },
];

const GUEST_CONFIG = {
  agent: '1',
  boot: 'order=scsi0',
  cores: 2,
  cpu: 'x86-64-v2-AES',
  digest: 'abc123shouldnotberendered',
  ide2: 'none,media=cdrom',
  memory: '4096',
  meta: 'creation-qemu=9.0.2',
  name: 'guest-one',
  net0: 'virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0',
};

const STORAGE = [
  {
    storage: 'local',
    type: 'dir',
    active: 1,
    enabled: 1,
    shared: 0,
    total: 70608257024,
    used: 13525012480,
    avail: 53884203008,
    content: 'vztmpl,iso,backup',
  },
  {
    storage: 'pool-inactive',
    type: 'zfspool',
    active: 0,
    enabled: 1,
    shared: 0,
    total: 0,
    used: 0,
    avail: 0,
    content: 'rootdir,images',
  },
];

const NETWORKS = [
  {
    iface: 'vmbr0',
    type: 'bridge',
    active: 1,
    autostart: 1,
    address: '10.0.0.2',
    cidr: '10.0.0.2/24',
    gateway: '10.0.0.1',
    bridge_ports: 'eno1',
    families: ['inet'],
  },
  { iface: 'eno1', type: 'eth', active: 1, autostart: 0 },
];

const CLUSTER_RESOURCES = [
  {
    type: 'node',
    id: 'node/node-a',
    node: 'node-a',
    status: 'online',
    cpu: 0.01,
    maxcpu: 8,
    mem: 5820997632,
    maxmem: 33539874816,
  },
  {
    type: 'qemu',
    id: 'qemu/610',
    vmid: 610,
    name: 'guest-one',
    node: 'node-a',
    status: 'running',
    cpu: 0.02,
    mem: 2147483648,
    maxmem: 4294967296,
    template: 0,
  },
  {
    type: 'lxc',
    id: 'lxc/106',
    vmid: 106,
    name: 'ct-one',
    node: 'node-a',
    status: 'running',
    cpu: 0.01,
    mem: 536870912,
    maxmem: 1073741824,
    template: 0,
  },
  { type: 'storage', id: 'storage/node-a/local', storage: 'local', node: 'node-a', status: 'available' },
];

// --- 1. Renderers produce markdown, not JSON --------------------------------------------------

function testRenderersProduceMarkdown() {
  const cases = [
    ['nodes', r.renderNodes(NODES)],
    ['node status', r.renderNodeStatus(NODE_STATUS, 'node-a')],
    ['guest list', r.renderGuestList(GUESTS, 'node-a', 'VM')],
    ['guest config', r.renderGuestConfig(GUEST_CONFIG, 'node-a', '610', 'VM')],
    ['storage', r.renderStorage(STORAGE, 'node-a')],
    ['networks', r.renderNetworks(NETWORKS, 'node-a')],
    ['cluster resources', r.renderClusterResources(CLUSTER_RESOURCES)],
    ['metrics', r.renderMetrics(GUESTS[0], 'node-a', '610')],
  ];
  for (const [label, out] of cases) {
    check(`${label}: renders markdown, not a JSON dump`, () => {
      assert.match(out, /^## /m, 'must open with a markdown heading');
      assert.doesNotMatch(out, /^\s*[[{]/, 'must not start with a raw JSON literal');
      // The old implementation embedded JSON.stringify output verbatim.
      assert.doesNotMatch(out, /"maxmem":/, 'must not contain raw JSON key syntax');
      assert.doesNotMatch(out, /\bundefined\b/, 'must never render the text undefined');
      assert.doesNotMatch(out, /\bNaN\b/, 'must never render NaN');
    });
  }
}

function testTablesAndFormatting() {
  const nodes = r.renderNodes(NODES);
  check('nodes: table with a row per node and an online count', () => {
    assert.match(nodes, /\| Node \| Status \| CPU \|/, 'header row');
    assert.match(nodes, /\|---\|/, 'separator row');
    assert.match(nodes, /node-a/);
    assert.match(nodes, /node-b/);
    assert.match(nodes, /\(2, 1 online\)/, 'must count online nodes, not just total');
  });

  check('nodes: bytes and load render at human scale', () => {
    assert.match(nodes, /GiB/, 'memory must be humanised, not raw bytes');
    assert.doesNotMatch(nodes, /33539874816/, 'raw byte counts must not leak into the table');
    assert.match(nodes, /1\.4%/, 'cpu is a 0..1 fraction and must render as a percentage');
  });

  check('guest list: counts running guests', () => {
    const out = r.renderGuestList(GUESTS, 'node-a', 'Container');
    assert.match(out, /## Containers on node-a \(2, 1 running\)/);
    assert.match(out, /guest-one/);
  });

  check('guest config: drops digest and keeps settings', () => {
    const out = r.renderGuestConfig(GUEST_CONFIG, 'node-a', '610', 'VM');
    assert.doesNotMatch(out, /abc123shouldnotberendered/, 'digest is noise, not configuration');
    assert.match(out, /`cores`/, 'setting names should be code-formatted');
    assert.match(out, /guest-one/, 'the guest name belongs in the heading');
  });

  check('storage: active flag and usage', () => {
    const out = r.renderStorage(STORAGE, 'node-a');
    assert.match(out, /\| local \| dir \| active \|/);
    assert.match(out, /pool-inactive \| zfspool \| inactive \|/, 'inactive storage must say so');
  });

  check('networks: numeric booleans become yes/no', () => {
    const out = r.renderNetworks(NETWORKS, 'node-a');
    assert.match(out, /\| vmbr0 \| bridge \| yes \|/);
    assert.doesNotMatch(out, /\| 1 \| 1 \|/, 'raw 0/1 flags should not reach the table');
  });

  check('cluster resources: type summary plus a broken-out guest table', () => {
    const out = r.renderClusterResources(CLUSTER_RESOURCES);
    assert.match(out, /### Guests \(2\)/, 'guests are what an operator is looking for');
    assert.match(out, /guest-one/);
    assert.match(out, /ct-one/);
    assert.match(out, /\| storage \| 1 \|/, 'summary counts every type');
  });
}

// --- 2. Degradation, not breakage -------------------------------------------------------------

function testDegradesOnUnexpectedShapes() {
  const shapes = [
    ['undefined', undefined],
    ['null', null],
    ['empty array', []],
    ['object where a list is expected', { unexpected: true }],
    ['rows missing every known field', [{}, {}]],
    ['rows with wrong-typed fields', [{ node: 'x', cpu: 'not-a-number', maxmem: 'huge', uptime: null }]],
  ];
  for (const [label, value] of shapes) {
    check(`renderers survive ${label}`, () => {
      const outputs = [
        r.renderNodes(value),
        r.renderGuestList(value, 'n', 'VM'),
        r.renderStorage(value, 'n'),
        r.renderNetworks(value, 'n'),
        r.renderClusterResources(value),
        r.renderNodeStatus(value, 'n'),
        r.renderGuestConfig(value, 'n', '1', 'VM'),
        r.renderMetrics(value, 'n'),
      ];
      for (const out of outputs) {
        assert.equal(typeof out, 'string');
        assert.doesNotMatch(out, /\bundefined\b/, 'no undefined may reach the output');
        assert.doesNotMatch(out, /\bNaN\b/, 'no NaN may reach the output');
        assert.doesNotMatch(out, /\[object Object\]/, 'no stringified object may reach the output');
      }
    });
  }

  check('a line break in a name or a setting cannot add a row', () => {
    const forged = 'x\n| 999 | forged | running |\r\u2028# heading';
    const outputs = [
      r.renderNodes([{ node: forged }]),
      r.renderGuestList([{ vmid: 1, name: forged }], 'n', 'VM'),
      r.renderGuestConfig({ name: forged, [forged]: 'v', 'a`b': 'v' }, 'n', '1', 'VM'),
      r.renderClusterResources([{ type: forged }]),
      r.renderNodeStatus({ pveversion: forged }, 'n'),
    ];
    for (const out of outputs) {
      assert.doesNotMatch(out, /^\| 999|^# heading|[\r\u2028]/m, out);
    }
  });

  check('a value cannot become a link, an image or HTML', () => {
    const out = r.renderNodes([{ node: '![x](https://x.invalid/) <img src=x>' }]);
    assert.ok(out.includes('!\\[x](https://x.invalid/) \\<img src=x>'), out);
  });

  check('a cell is cut to a readable length, and a row that is not an object is left out', () => {
    assert.ok(r.renderNodes([{ node: 'n'.repeat(5000) }]).length < 1000);
    assert.match(r.renderNodes([null, 'text', { node: 'real' }]), /\(1, 0 online\)[^]*real/);
  });

  check('a value containing a pipe cannot break the table', () => {
    const out = r.renderNodes([{ node: 'a|b', status: 'online' }]);
    assert.match(out, /a\\\|b/, 'pipes in values must be escaped');
  });

  check('a backslash in a value survives the escaping, next to a pipe or not', () => {
    // Escaping only the pipe kept the cell intact but lost the value's own backslash: a\|b reached
    // the markdown as a\\|b, which renders as a|b. Escaped first, it reaches it as a\\\|b.
    const piped = r.renderNodes([{ node: 'a\\|b', status: 'online' }]);
    assert.ok(piped.includes('a\\\\\\|b'), `a backslash before a pipe was not escaped:\n${piped}`);
    const windowsPath = r.renderNodes([{ node: 'C:\\dir', status: 'online' }]);
    assert.ok(windowsPath.includes('C:\\\\dir'), `a lone backslash was not escaped:\n${windowsPath}`);
  });
}

// --- 3. realm / verify_ssl precedence ---------------------------------------------------------

function testRealmAndVerifySslPrecedence() {
  // The notes are read once, by the loader of the store file, for records from before the fields
  // existed. What reaches the client is a field, so these go through the loader.
  const storeFile = require(path.join(DIST, 'creds-crypto.js'));
  const load = (entry) => {
    fs.writeFileSync(path.join(dataDir, 'mcp_creds_store.json'), JSON.stringify({ legacy: entry }));
    return storeFile.readCredsStoreFile().legacy;
  };

  check('realm: explicit field wins over the notes marker', () => {
    assert.equal(client.getRealm(load({ realm: 'pve', notes: 'realm:pam' })), 'pve');
  });
  check('realm: a notes marker still works for older credentials', () => {
    assert.equal(client.getRealm(load({ notes: 'host box, realm:pve, whatever' })), 'pve');
  });
  check('realm: defaults to pam', () => {
    assert.equal(client.getRealm(load({})), 'pam');
    assert.equal(client.getRealm(load({ notes: 'no marker here' })), 'pam');
  });

  check('verify_ssl: explicit false wins over notes', () => {
    assert.equal(client.getVerifySsl(load({ verify_ssl: false, notes: '' })), false);
  });
  check('verify_ssl: explicit true wins over a notes opt-out', () => {
    assert.equal(
      client.getVerifySsl(load({ verify_ssl: true, notes: 'verify_ssl:false' })),
      true,
      'an explicit field must not be overridden by leftover free text',
    );
  });
  check('verify_ssl: a notes marker still disables verification for older credentials', () => {
    assert.equal(client.getVerifySsl(load({ notes: 'lab box, verify_ssl:false' })), false);
  });
  check('verify_ssl: defaults to VERIFY when nothing is set', () => {
    assert.equal(client.getVerifySsl(load({})), true);
    // The dangerous historical case: a typo in the free-text marker silently meant verify.
    assert.equal(client.getVerifySsl(load({ notes: 'verify_sll:false' })), true);
  });
  check('the client itself takes no setting from the notes', () => {
    assert.equal(client.getRealm({ notes: 'realm:pve' }), 'pam');
    assert.equal(client.getVerifySsl({ notes: 'verify_ssl:false' }), true);
  });
}

// --- 4. Non-JSON responses are named --------------------------------------------------------

function testNonJsonResponseIsNamed() {
  check('a plain-text Proxmox body names path, status and body', () => {
    const err = client.describeNonJsonResponse(
      'Proxmox API',
      '/nodes',
      501,
      "no such file '/nodes'",
      new SyntaxError('Unexpected token \'o\', "no such fil"... is not valid JSON'),
    );
    assert.match(err.message, /\/nodes/, 'must name the path that was requested');
    assert.match(err.message, /501/, 'must report the HTTP status');
    assert.match(err.message, /no such file/, 'must include what the server actually said');
    assert.match(err.message, /api2\/json/, 'must point at the likely cause');
  });

  check('an empty body is described rather than rendered blank', () => {
    const err = client.describeNonJsonResponse('Proxmox API', '/x', 204, '', new SyntaxError('boom'));
    assert.match(err.message, /empty body/);
  });

  check('a huge body is truncated', () => {
    const err = client.describeNonJsonResponse('Proxmox API', '/x', 500, 'z'.repeat(5000), new SyntaxError('boom'));
    assert.ok(err.message.length < 700, `error message must stay readable, was ${err.message.length}`);
  });

  // The message was already good. What was missing is the ORIGINAL error object.
  //
  // This site folded the parse failure's message into a string and then dropped the error itself,
  // so everything structural about it — its type, its stack, the offset at which the body stopped
  // being JSON — died at the moment the string was built. eslint's preserve-caught-error never
  // fired here and never will: that rule catches a bare rethrow that DISCARDS the caught error,
  // and this site did not discard it, it spent it on prose. Same lost diagnostic, different
  // clothes. So the guard has to be a test, not a lint rule.
  //
  // Both halves are asserted together on purpose. `cause` alone would let someone "simplify" the
  // message away; the message alone is what shipped before and is exactly the hole being closed.
  check('the original parse error survives as .cause, and the message keeps path and status', () => {
    const parseError = new SyntaxError('Unexpected token \'n\', "no such fil"... is not valid JSON');
    const err = client.describeNonJsonResponse(
      'Proxmox API',
      '/api2/json/nodes',
      501,
      "no such file '/nodes'",
      parseError,
    );

    assert.strictEqual(
      err.cause,
      parseError,
      'the caught parse error must be attached as cause, not merely quoted into the message',
    );
    assert.ok(err.cause instanceof SyntaxError, 'cause must stay a structured error, not a string');
    assert.match(err.message, /\/api2\/json\/nodes/, 'the message must still name the path');
    assert.match(err.message, /501/, 'the message must still report the HTTP status');
  });

  // A non-Error throw must not be silently dropped either. JSON.parse always throws a SyntaxError,
  // but the parameter is typed `unknown` and the next caller of this helper may not be JSON.parse.
  check('a non-Error thrown value is still preserved as .cause', () => {
    const thrown = { kind: 'not-an-error', detail: 'thrown by something that is not JSON.parse' };
    const err = client.describeNonJsonResponse('Proxmox API', '/x', 500, 'plain text', thrown);
    assert.strictEqual(err.cause, thrown, 'a non-Error cause must be preserved verbatim');
    assert.match(err.message, /could not be parsed/, 'and the human-readable fallback still applies');
  });

  // The two siblings in this file are NOT the same defect, and this records why so the next
  // reader does not go looking for a cause to attach.
  //
  // describeTicketRejection runs AFTER a successful JSON.parse — the body parsed fine and simply
  // carried no ticket. describeHttpFailure runs on the status code, BEFORE any parse. Neither has
  // a caught error in scope, which is why neither takes one: there is nothing to preserve.
  check('the siblings take no error, because no error is caught at their call sites', () => {
    assert.equal(client.describeTicketRejection.length, 3, 'usernameWithRealm, statusCode, body');
    assert.equal(client.describeHttpFailure.length, 4, 'path, statusCode, body, authMode');
    assert.equal(
      client.describeNonJsonResponse.length,
      5,
      'what, path, statusCode, body, error — this is the only one of the three handed a caught error',
    );
  });
}

// A rejected login must say it was REJECTED, and by whom.
//
// The old branch threw a bare "Authentication failed: invalid Proxmox ticket response" — it parsed
// the body successfully and then discarded both it and the status code, while the non-JSON branch
// beside it reported both. Every distinct cause arrived as one indistinguishable sentence, and it
// cost a real audit real time: someone had to reason from Proxmox's auth design to work out that
// their credential held an API token, because the message could not tell them.
function testTicketRejectionIsDiagnosable() {
  check('a 401 says the credentials were REFUSED, not that the response was invalid', () => {
    const err = client.describeTicketRejection('root@pam', 401, '{"data":null}');
    assert.match(err.message, /REFUSED/, 'must name what actually happened');
    assert.match(err.message, /401/, 'must carry the status code it had in hand');
    assert.doesNotMatch(
      err.message,
      /invalid Proxmox ticket response/,
      'must not blame the response shape for an authentication rejection',
    );
  });

  check('the identity presented is named, because a wrong realm is invisible otherwise', () => {
    // root@pam and root@pve are DIFFERENT logins. Without this, a realm mistake looks identical
    // to a wrong password.
    const err = client.describeTicketRejection('auditor@pve', 401, '{"data":null}');
    assert.match(err.message, /auditor@pve/);
    assert.match(err.message, /realm/i, 'must point at the realm as a candidate cause');
  });

  check('the API-token trap is called out by name', () => {
    // The exact confusion hit during a live audit: an API token stored as a password can never
    // produce a ticket, because tokens authenticate via a header and not /access/ticket at all.
    const err = client.describeTicketRejection('root@pam', 401, '{"data":null}');
    assert.match(err.message, /PVEAPIToken/, 'must name the header a token actually uses');
    assert.match(err.message, /token/i);
  });

  check('a non-401 with no ticket is reported differently from a refusal', () => {
    const err = client.describeTicketRejection('root@pam', 200, '{"data":{}}');
    assert.doesNotMatch(err.message, /REFUSED/, '200 with no ticket is not a credential rejection');
    assert.match(err.message, /200/);
  });

  check('the secret never appears, and the message stays readable', () => {
    const err = client.describeTicketRejection('root@pam', 401, 'x'.repeat(5000));
    assert.ok(err.message.length < 900, `must stay readable, was ${err.message.length}`);
    assert.doesNotMatch(err.message, /password=/i, 'must never echo credential material');
  });
}

// Proxmox speaks two DIFFERENT authentication protocols, not two strengths of one.
//
// A ticket (type: password) POSTs to /access/ticket and carries a PVEAuthCookie afterwards. A
// token (type: apiKey) never touches /access/ticket at all — it sends an Authorization header on
// every request. That is why storing a token as a password could never work, and why the only
// working credential against the live cluster was a ROOT PASSWORD while a scoped read-only token
// sat unusable.
function testTokenAuthentication() {
  check('a token identifier is validated, not handed to Proxmox to reject', () => {
    // A malformed identifier otherwise produces a 401 with an unhelpful body, and the operator
    // debugs Proxmox instead of their own typo.
    assert.deepEqual(client.parseProxmoxTokenId('root@pam!mcp-readonly'), {
      user: 'root',
      realm: 'pam',
      name: 'mcp-readonly',
    });
    for (const bad of ['root@pam', 'root!mcp-readonly', 'mcp-readonly', 'root@pam!a!b', '']) {
      assert.throws(() => client.parseProxmoxTokenId(bad), /USER@REALM!TOKENID/, `must reject '${bad}'`);
    }
  });

  check('token mode sends PVEAPIToken and no cookie', () => {
    const headers = client.buildAuthHeaders(
      {
        hostname: 'h',
        port: 8006,
        authMode: 'token',
        tokenId: 'root@pam!ro',
        tokenSecret: 'S3CR3T',
        realm: 'pam',
        verify_ssl: true,
      },
      null,
    );
    assert.equal(headers.Authorization, 'PVEAPIToken=root@pam!ro=S3CR3T');
    assert.ok(!('Cookie' in headers), 'a token must not send a PVEAuthCookie');
    // CSRFPreventionToken belongs to cookie auth; Proxmox does not expect it with a token.
    assert.ok(!('CSRFPreventionToken' in headers), 'a token must not send a CSRF token');
  });

  check('ticket mode is unchanged', () => {
    const headers = client.buildAuthHeaders(
      { hostname: 'h', port: 8006, authMode: 'ticket', realm: 'pam', verify_ssl: true },
      { ticket: 'PVE:tick', CSRFPreventionToken: 'csrf' },
    );
    assert.equal(headers.Cookie, 'PVEAuthCookie=PVE:tick');
    assert.equal(headers.CSRFPreventionToken, 'csrf');
    assert.ok(!('Authorization' in headers), 'ticket auth must not send an Authorization header');
  });
}

// A response whose STATUS says it failed must never resolve as data.
//
// Nothing read response.statusCode. Proxmox answers unauthorised/forbidden with valid JSON —
// typically {"data":null} — so `payload.data ?? payload` resolved happily and every tool returned
// a normal result. A 401 became "0 nodes"; a 403 became an empty list. For a discovery tool
// feeding a CMDB that reads as "the cluster is empty" rather than "you were not allowed to look",
// and a SCOPED token is precisely the credential that gets 403 on some paths and 200 on others.
function testHttpFailuresAreNotSilentlySuccessful() {
  check('a 403 explains permission, and mentions token privilege separation', () => {
    const err = client.describeHttpFailure('/api2/json/nodes', 403, '{"data":null}', 'token');
    assert.match(err.message, /403/);
    assert.match(err.message, /not permitted/i);
    assert.match(err.message, /Privilege Separation/i, 'the most common cause for a scoped token');
  });

  check('a 401 names the right cause for each auth mode', () => {
    assert.match(client.describeHttpFailure('/x', 401, '', 'token').message, /token was rejected/i);
    assert.match(client.describeHttpFailure('/x', 401, '', 'ticket').message, /ticket was rejected|expired/i);
  });

  check('the failing path and body are carried, and stay readable', () => {
    const err = client.describeHttpFailure('/api2/json/nodes', 500, 'z'.repeat(5000), 'ticket');
    assert.match(err.message, /\/api2\/json\/nodes/);
    assert.ok(err.message.length < 500, `must stay readable, was ${err.message.length}`);
  });
}

function main() {
  testTokenAuthentication();
  testHttpFailuresAreNotSilentlySuccessful();
  testRenderersProduceMarkdown();
  testTablesAndFormatting();
  testDegradesOnUnexpectedShapes();
  testRealmAndVerifySslPrecedence();
  testNonJsonResponseIsNamed();
  testTicketRejectionIsDiagnosable();

  if (failures > 0) {
    console.error(`FAIL test_proxmox_rendering (${failures} assertion(s) failed)`);
    process.exit(1);
  }
  console.log('PASS test_proxmox_rendering');
}

main();
