'use strict';

// For net-utils, nmap and snmp the security boundary is not Node — it is the
// container (docker/compose.yml) or the systemd unit (scripts/install_ubuntu.sh).
// That boundary is held together by pairings that live in DIFFERENT files and
// fail at tool-call time on a deployed host, not at commit time, when they
// drift. This suite pins each pairing:
//
//  1. In the image, the file capabilities setcap puts on /usr/bin/nmap must be
//     a subset of the container's cap_add. nmap is capped +eip — the +e (effective) bit makes the
//     kernel treat "requested file capability masked by the bounding set" as
//     an execve failure: EVERY nmap tool dies with EPERM, wearing no
//     explanation. Adding a cap to the setcap line and not the matching
//     grant list is exactly the one-file edit a reviewer will not catch.
//     On a bare host the binary has none: a file capability there belongs to
//     every account on the host. The unit's AmbientCapabilities are the grant,
//     and the installer takes back what an earlier release set.
//  2. AmbientCapabilities must be a subset of CapabilityBoundingSet, or
//     systemd refuses to start the unit at all (EXIT_CAPABILITIES).
//  3. The unit's RestrictAddressFamilies list must keep every load-bearing
//     family. AF_PACKET is how libpcap captures SYN-scan replies, AF_NETLINK
//     is interface/route enumeration (nmap, getifaddrs), AF_UNIX is
//     nss-resolve and journal plumbing. "Tightening" the list breaks
//     discovery tools at runtime on the deployed host only — the unit still
//     starts, the health check still passes.
//  4. Options that are KNOWN to break this workload must not reappear in a
//     later hardening sweep: MemoryDenyWriteExecute kills V8's JIT (node dies
//     at startup). For the container, `no-new-privileges` would leave the non-root container user no route to raw sockets at all
//     (Docker grants ambient capabilities to nobody). The unit has
//     NoNewPrivileges, because its ambient capabilities survive it: SYN, UDP
//     and ping scans were run under it. If you have VERIFIED
//     the interaction and want one of these, this test is the place you
//     record that decision — update the assertion and say so in its message.
//  5. docs/SECURITY_MODEL.md states the compose posture in prose ("runs as the
//     non-root `mcpuser`, with a read-only root filesystem, every capability
//     dropped except..."). The
//     read_only/cap_drop assertions keep that sentence true — silently
//     dropping them turns the security document into fiction.
//
// Deliberately NOT here: generic "hardening present" checks on options whose
// loss breaks nothing and whose presence this repo's docs do not claim.
// Compose assertions are usually decorative; the ones above are kept because
// each names a concrete failure (exec EPERM, unit refuses to start, scans
// break at runtime, node dies, docs/SECURITY_MODEL.md lies) that no other check
// reaches.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO = path.join(__dirname, '..');
const DOCKERFILE = path.join(REPO, 'docker', 'Dockerfile');
const COMPOSE = path.join(REPO, 'docker', 'compose.yml');
const INSTALLER = path.join(REPO, 'scripts', 'install_ubuntu.sh');

// cap_net_raw -> NET_RAW, the spelling compose and systemd use.
function normalizeCap(cap) {
  return cap.trim().toUpperCase().replace(/^CAP_/, '');
}

/** The caps named by `setcap <caps>+eip /usr/bin/nmap` in the given file. */
function setcapCaps(filePath) {
  const text = fs.readFileSync(filePath, 'utf8');
  const m = /setcap\s+([a-z_,]+)\+eip\s+\/usr\/bin\/nmap/.exec(text);
  assert.ok(
    m,
    `${path.basename(filePath)}: expected a "setcap <caps>+eip /usr/bin/nmap" line; ` +
      'if the file-capability grant moved or was removed, the exec-boundary pairings below no longer apply as written',
  );
  return m[1].split(',').map(normalizeCap);
}

/**
 * The systemd unit template: the heredoc the installer writes to $UNIT_FILE.
 * Returned as { name: value } for DIRECTIVE lines only — comment lines are
 * skipped, which matters because the comments deliberately discuss the very
 * directives (NoNewPrivileges=yes, MemoryDenyWriteExecute) that must not be
 * present as directives.
 */
function unitDirectives() {
  const text = fs.readFileSync(INSTALLER, 'utf8');
  const lines = text.split('\n');
  const start = lines.findIndex((l) => /^cat > "\$UNIT_FILE" <<EOF$/.test(l));
  assert.ok(start >= 0, 'install_ubuntu.sh: unit heredoc (cat > "$UNIT_FILE" <<EOF) not found');
  const end = lines.indexOf('EOF', start + 1);
  assert.ok(end > start, 'install_ubuntu.sh: unit heredoc terminator not found');

  const directives = {};
  for (const line of lines.slice(start + 1, end)) {
    if (/^\s*#/.test(line) || !line.includes('=')) continue;
    const m = /^([A-Za-z]+)=(.*)$/.exec(line);
    if (m) directives[m[1]] = m[2].trim();
  }
  return directives;
}

/**
 * The mcp-server service block of compose.yml, without a YAML parser: from the
 * `  mcp-server:` line to the next 2-space-indented key. Kept dumb on purpose —
 * a structural reshuffle of the compose file SHOULD fail here and force a look.
 */
function mcpServerBlock() {
  const lines = fs.readFileSync(COMPOSE, 'utf8').split('\n');
  const start = lines.findIndex((l) => /^ {2}mcp-server:\s*$/.test(l));
  assert.ok(start >= 0, 'compose.yml: mcp-server service not found');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

/** Non-comment lines of a `key:` list within the block: `      - item`. */
function composeList(block, key) {
  const start = block.findIndex((l) => new RegExp(`^ {4}${key}:\\s*$`).test(l));
  if (start < 0) return null;
  const items = [];
  for (let i = start + 1; i < block.length; i++) {
    const line = block[i];
    if (/^\s*#/.test(line) || /^\s*$/.test(line)) continue;
    const m = /^ {6}-\s+["']?([^"'\s]+)["']?\s*$/.exec(line);
    if (!m) break;
    items.push(m[1]);
  }
  return items;
}

function assertSubset(subset, superset, message) {
  const missing = subset.filter((c) => !superset.includes(c));
  assert.deepStrictEqual(missing, [], message(missing));
}

function main() {
  // -- 1a. Dockerfile setcap vs compose cap_add ------------------------------
  const imageCaps = setcapCaps(DOCKERFILE);
  const block = mcpServerBlock();
  const capAdd = composeList(block, 'cap_add');
  assert.ok(capAdd, 'compose.yml mcp-server: cap_add list not found');
  assertSubset(
    imageCaps,
    capAdd.map(normalizeCap),
    (missing) =>
      `docker/Dockerfile setcaps /usr/bin/nmap with [${missing.join(', ')}] but docker/compose.yml ` +
      'mcp-server cap_add does not grant it; the bounding set masks the file capability and the +e bit ' +
      'makes execve of nmap fail EPERM — every nmap tool in the lab dies with no useful error',
  );

  // -- 1b. The installer grants nmap nothing, and takes back an old grant ----
  const installer = fs
    .readFileSync(INSTALLER, 'utf8')
    .split('\n')
    .filter((line) => !/^\s*(?:#|warn )/.test(line))
    .join('\n');
  assert.deepStrictEqual(
    [...installer.matchAll(/\bsetcap\b[^|]*/g)].map((m) => m[0].trim()),
    ['setcap -r /usr/bin/nmap'],
    'install_ubuntu.sh sets a file capability, which every account on the host then has',
  );
  // As getcap prints what earlier releases set, and two grants that are not theirs.
  const pattern = /\[\[ "\$nmap_caps" == (\S+) \]\]/.exec(installer);
  assert.ok(pattern, 'install_ubuntu.sh no longer recognises the grant of an earlier release');
  for (const [caps, theirs] of [
    ['/usr/bin/nmap cap_net_bind_service,cap_net_admin,cap_net_raw=eip', true],
    ['/usr/bin/nmap cap_net_raw=eip', false],
    ['', false],
  ]) {
    const { status } = spawnSync('bash', ['-c', `[[ "$1" == ${pattern[1]} ]]`, 'bash', caps]);
    assert.strictEqual(status === 0, theirs, caps);
  }
  const unit = unitDirectives();
  assert.ok(unit.CapabilityBoundingSet, 'unit template: CapabilityBoundingSet directive not found');
  const bounding = unit.CapabilityBoundingSet.split(/\s+/).map(normalizeCap);

  // -- 2. AmbientCapabilities within the bounding set ------------------------
  assert.ok(unit.AmbientCapabilities, 'unit template: AmbientCapabilities directive not found');
  const ambient = unit.AmbientCapabilities.split(/\s+/).map(normalizeCap);
  assertSubset(
    ['NET_RAW', 'NET_ADMIN'],
    ambient,
    (missing) => `unit template: without ambient [${missing.join(', ')}] nmap has no raw sockets on the host`,
  );
  assertSubset(
    ambient,
    bounding,
    (missing) =>
      `unit template: AmbientCapabilities grants [${missing.join(', ')}] outside CapabilityBoundingSet; ` +
      'systemd refuses to start the unit (EXIT_CAPABILITIES)',
  );

  // -- 3. The load-bearing address families ----------------------------------
  assert.ok(
    unit.RestrictAddressFamilies,
    'unit template: RestrictAddressFamilies directive missing — either the unit lost its ' +
      'address-family confinement, or it moved and this test needs to follow it',
  );
  const families = unit.RestrictAddressFamilies.split(/\s+/);
  assertSubset(
    ['AF_UNIX', 'AF_INET', 'AF_INET6', 'AF_NETLINK', 'AF_PACKET'],
    families,
    (missing) =>
      `unit template: RestrictAddressFamilies dropped [${missing.join(', ')}]. Every listed family is ` +
      'load-bearing (AF_PACKET: libpcap capture for nmap SYN scans; AF_NETLINK: interface/route ' +
      'enumeration; AF_UNIX: nss-resolve and journal plumbing) and the loss surfaces only at ' +
      'tool-call time on the deployed host — the unit starts fine',
  );

  // -- 4a. Known-breaking unit options stay out ------------------------------
  assert.ok(
    !('MemoryDenyWriteExecute' in unit),
    "unit template: MemoryDenyWriteExecute breaks V8's JIT — node dies at startup. " +
      'If you have measured otherwise on the shipped node version, update this assertion and say so',
  );
  for (const [name, value] of [
    ['NoNewPrivileges', 'yes'],
    ['UMask', '0077'],
    ['MemoryMax', '1G'],
    ['TasksMax', '512'],
    ['ProtectSystem', 'strict'],
    ['PrivateTmp', 'yes'],
    ['RestrictSUIDSGID', 'yes'],
  ]) {
    assert.strictEqual(unit[name], value, `unit template: ${name}`);
  }
  // The server reads /proc of its own child, and the snmp and net-utils tools read others'.
  assert.ok(!('ProtectProc' in unit), 'unit template: ProtectProc hides the processes the server has to see');

  // -- 4b. no-new-privileges stays out of the lab container ------------------
  const securityOpt = composeList(block, 'security_opt') || [];
  const nnp = securityOpt.find((o) => o.startsWith('no-new-privileges'));
  assert.ok(
    !nnp || nnp === 'no-new-privileges:false',
    'compose.yml mcp-server: no-new-privileges strips the file-capability elevation on ' +
      '/usr/bin/nmap, and the non-root container user has NO other route to raw sockets ' +
      '(Docker grants ambient capabilities to nobody) — every -sS/-sU scan fails at socket time. ' +
      'Coherent alternative if raw scans are not needed: keep it AND drop the cap_add grants, ' +
      'then update this assertion to record the decision',
  );

  // -- 5. The posture docs/SECURITY_MODEL.md states in prose ----------------
  const capDrop = composeList(block, 'cap_drop');
  assert.ok(
    capDrop && capDrop.map(normalizeCap).includes('ALL'),
    'compose.yml mcp-server: cap_drop ALL is gone; docs/SECURITY_MODEL.md ("The container and the systemd unit") ' +
      'states the mcp-server container runs with "every capability dropped except" the three it names — make ' +
      'the file true or fix the document',
  );
  assert.ok(
    block.some((l) => /^ {4}read_only:\s*true\s*$/.test(l)),
    'compose.yml mcp-server: read_only: true is gone; docs/SECURITY_MODEL.md ("The container and the systemd ' +
      'unit") states the mcp-server container runs with a read-only root filesystem — make the file true or ' +
      'fix the document',
  );
  const tmpfs = composeList(block, 'tmpfs') || [];
  assert.ok(
    tmpfs.some((t) => t === '/tmp' || t.startsWith('/tmp:')),
    'compose.yml mcp-server: read-only rootfs without a /tmp tmpfs — os.tmpdir() consumers and ' +
      'spawned tools get EROFS at runtime',
  );

  console.log(
    'PASS test_exec_boundary_parity (setcap/cap_add/bounding-set pairings, address families, rejected options)',
  );
}

main();
