'use strict';

// Regression test for numeric env parsing in createAppConfig (launch-readiness audit):
// malformed numeric env vars must fall back to the documented default, never propagate NaN.

const assert = require('node:assert/strict');
const { createAppConfig } = require('../dist-ts/src/server.js');

// Env vars that must survive a malformed value by falling back to a finite default.
const NUMERIC_CASES = [
  { env: 'HTTP_PORT', path: (c) => c.port, def: 6270 },
  { env: 'OAUTH_TOKEN_CACHE_TTL', path: (c) => c.oauth.tokenCacheTtl, def: 300 },
  { env: 'AMQP_PREFETCH_COUNT', path: (c) => c.amqp.prefetch, def: 1 },
  { env: 'AMQP_RECONNECT_DELAY', path: (c) => c.amqp.reconnectDelay, def: 5000 },
  { env: 'AMQP_MAX_RETRY_ATTEMPTS', path: (c) => c.amqp.maxReconnectAttempts, def: 10 },
  { env: 'AMQP_MESSAGE_TTL', path: (c) => c.amqp.messageTTL, def: 3600000 },
  { env: 'AMQP_QUEUE_TTL', path: (c) => c.amqp.queueTTL, def: 7200000 },
  { env: 'AMQP_RECOVERY_RETRY_INTERVAL', path: (c) => c.amqp.recoveryRetryInterval, def: 30000 },
  { env: 'AMQP_RECOVERY_BACKOFF_MULTIPLIER', path: (c) => c.amqp.recoveryBackoffMultiplier, def: 1.5 },
  { env: 'AMQP_RECOVERY_MAX_RETRY_INTERVAL', path: (c) => c.amqp.recoveryMaxRetryInterval, def: 300000 },
  { env: 'CLAIMS_EXPORT_TIMEOUT_MS', path: (c) => c.discoveryClaims.exportTimeoutMs, def: 10000 },
];

function clearEnv() {
  for (const { env } of NUMERIC_CASES) delete process.env[env];
  delete process.env.PORT;
  delete process.env.AMQP_RECOVERY_MAX_RETRIES;
  delete process.env.AMQP_MAX_RETRY_INTERVAL;
  delete process.env.AMQP_RETRY_INTERVAL;
}

function main() {
  // 1. Malformed value -> default, never NaN.
  for (const { env, path, def } of NUMERIC_CASES) {
    clearEnv();
    process.env[env] = 'not-a-number';
    const value = path(createAppConfig());
    assert.ok(Number.isFinite(value), `${env}=malformed must not produce NaN`);
    assert.equal(value, def, `${env}=malformed must fall back to default ${def}`);
  }

  // 2. Valid value passes through.
  clearEnv();
  process.env.HTTP_PORT = '8080';
  assert.equal(createAppConfig().port, 8080, 'valid HTTP_PORT should pass through');

  // 3. The recoveryMaxRetries = -1 sentinel (infinite) must be preserved, and unset also -1.
  clearEnv();
  assert.equal(createAppConfig().amqp.recoveryMaxRetries, -1, 'unset recoveryMaxRetries defaults to -1 sentinel');
  process.env.AMQP_RECOVERY_MAX_RETRIES = '-1';
  assert.equal(createAppConfig().amqp.recoveryMaxRetries, -1, 'explicit -1 sentinel preserved (not clamped)');
  process.env.AMQP_RECOVERY_MAX_RETRIES = 'garbage';
  assert.equal(createAppConfig().amqp.recoveryMaxRetries, -1, 'malformed recoveryMaxRetries falls back to -1');

  // 4. Backoff-disable special case survives.
  clearEnv();
  process.env.AMQP_EXPONENTIAL_BACKOFF = 'false';
  assert.equal(
    createAppConfig().amqp.recoveryBackoffMultiplier,
    1,
    'AMQP_EXPONENTIAL_BACKOFF=false forces multiplier 1',
  );
  delete process.env.AMQP_EXPONENTIAL_BACKOFF;

  clearEnv();
  console.log('PASS test_config_env_parsing');
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
