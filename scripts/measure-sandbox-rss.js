#!/usr/bin/env node
'use strict';

/**
 * MEASURES THE SHARED SANDBOX'S RSS, AND THE PER-PROCESS ALTERNATIVE IT IS ARGUED AGAINST.
 *
 * Why this is a script and not a suite: an RSS assertion is machine-dependent — it would either be
 * loose enough to assert nothing or tight enough to redden on somebody else's box. So the number
 * lives in docs/PLUGIN_SANDBOXING.md and this is how it is re-derived. A figure in a document with
 * no way to reproduce it is the same problem as an estimate.
 *
 * It measures the SHIPPED child: the same `SandboxSupervisor`, the same `computeSharedTierGrants`,
 * the same entry point production spawns. It does not build a fixture — the design's original
 * 73.5 MB figure came from a synthetic probe that did not load the MCP SDK, and that is precisely
 * the gap this script exists to stop reopening.
 *
 * Controls, because a bare number proves little: a plain `node` and a `node --permission` under the
 * real grant set bracket how much of the total is the runtime rather than anything this repo wrote.
 *
 * Usage:  node scripts/measure-sandbox-rss.js
 * Requires: a current `npm run build:ts` (it loads from dist-ts) and Linux (/proc/<pid>/status).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const { SandboxSupervisor } = require(path.join(REPO_ROOT, 'dist-ts/src/sandbox/supervisor.js'));
const { computeSharedTierGrants, buildNodeArgs } = require(path.join(REPO_ROOT, 'dist-ts/src/sandbox/grants.js'));

/** Tenants that route without a write grant. credentials and proxmox cannot; see the tier module. */
const MEASURABLE_TENANTS = ['prompts', 'openapi-bridge', 'zabbix'];
const SILENT = { debug() {}, info() {}, warn() {}, error() {} };

const mb = (kb) => (kb / 1024).toFixed(1);

function rssKb(pid) {
  const match = fs.readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+) kB$/m);
  if (!match) throw new Error(`no VmRSS for pid ${pid}`);
  return Number(match[1]);
}

/**
 * RSS climbs as pages are touched, so a single read is a lower bound on a process that has not
 * finished starting. Sample to a settled maximum instead.
 */
async function settledMax(pids, ms) {
  const peak = {};
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    for (const pid of pids) peak[pid] = Math.max(peak[pid] || 0, rssKb(pid));
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return peak;
}

/** A child that loads nothing and reports its own RSS — the runtime floor. */
function controlRss(extraArgs) {
  const script = 'setTimeout(()=>{process.stdout.write(String(process.memoryUsage().rss));},2500)';
  const result = spawnSync(process.execPath, [...extraArgs, '-e', script], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (result.status !== 0) {
    return { error: (result.stderr || 'spawn failed').trim().split('\n')[0] };
  }
  return { kb: Math.round(Number(result.stdout) / 1024) };
}

async function startSandbox(label, plugins) {
  const grants = computeSharedTierGrants({ repoRoot: REPO_ROOT, plugins });
  const supervisor = new SandboxSupervisor({
    name: label,
    repoRoot: REPO_ROOT,
    computeGrants: () => grants,
    requestTimeoutMs: 30_000,
    logger: SILENT,
  });
  await supervisor.start();
  const activated = [];
  const failed = [];
  for (const name of plugins) {
    try {
      await supervisor.activate(name, path.join(REPO_ROOT, 'plugins', 'src', name));
      activated.push(name);
    } catch (error) {
      failed.push(`${name} (${String(error.message).slice(0, 80)})`);
    }
  }
  return { supervisor, activated, failed, grantCount: grants.readPaths.length };
}

async function main() {
  console.log(`node ${process.version} | ${os.hostname()} | ${os.cpus().length} cpu`);
  console.log();

  const bare = controlRss([]);
  const permissioned = controlRss(
    buildNodeArgs(computeSharedTierGrants({ repoRoot: REPO_ROOT, plugins: [] }).readPaths),
  );
  console.log('CONTROLS');
  console.log(`  bare node ......................... ${bare.kb ? `${mb(bare.kb)} MB` : bare.error}`);
  console.log(
    `  node --permission + real grants ... ${permissioned.kb ? `${mb(permissioned.kb)} MB` : permissioned.error}`,
  );
  console.log();

  console.log('SHARED SANDBOX (one child, all tenants)');
  let sharedPeak = null;
  for (const count of [2, 3]) {
    const tenants = MEASURABLE_TENANTS.slice(0, count);
    const run = await startSandbox(`rss-shared-${count}`, tenants);
    try {
      const peak = await settledMax([run.supervisor.pid], 3000);
      const kb = peak[run.supervisor.pid];
      if (count === 3) sharedPeak = kb;
      console.log(`  ${count} tenants (${run.activated.join(', ')}) ... ${mb(kb)} MB`);
      if (run.failed.length) console.log(`     NOT ACTIVATED: ${run.failed.join(', ')}`);
    } finally {
      await run.supervisor.stop().catch(() => {});
    }
  }
  console.log();

  console.log('PER-PROCESS ALTERNATIVE (one child each, same tenants)');
  const solos = [];
  try {
    for (const name of MEASURABLE_TENANTS) {
      solos.push(await startSandbox(`rss-solo-${name}`, [name]));
    }
    const pids = solos.map((s) => s.supervisor.pid);
    const peak = await settledMax(pids, 3000);
    let total = 0;
    MEASURABLE_TENANTS.forEach((name, i) => {
      total += peak[pids[i]];
      console.log(`  ${name.padEnd(18)} ${mb(peak[pids[i]])} MB`);
    });
    console.log(`  ${'TOTAL'.padEnd(18)} ${mb(total)} MB`);
    if (sharedPeak) {
      console.log();
      console.log(
        `RATIO at ${MEASURABLE_TENANTS.length} tenants: ${(total / sharedPeak).toFixed(2)}x ` +
          `(${mb(total)} MB per-process against ${mb(sharedPeak)} MB shared)`,
      );
    }
  } finally {
    for (const solo of solos) await solo.supervisor.stop().catch(() => {});
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
