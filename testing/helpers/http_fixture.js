'use strict';

// A real HTTP server on an ephemeral loopback port, and a way to make deadlines pass quickly.

const http = require('node:http');

/**
 * Starts a server that records each request, body included, and answers with `respond(res, hit)`.
 * Returns { url, hits, close }.
 */
async function startHttp(respond) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const hit = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() };
      hits.push(hit);
      respond(res, hit);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Sends headers and the start of a body, and never the rest. */
function stall(res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.write('{"a":');
}

/** Sends a body that does not end until the client goes away. */
function endless(res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const more = () => {
    while (!res.destroyed && res.write(chunk));
  };
  res.on('drain', more);
  more();
}

/** Runs `fn` with every AbortSignal.timeout cut to `ms`. Returns the lengths that were asked for. */
async function withShortDeadlines(ms, fn) {
  const real = AbortSignal.timeout;
  const asked = [];
  AbortSignal.timeout = (length) => {
    asked.push(length);
    return real.call(AbortSignal, Math.min(length, ms));
  };
  try {
    await fn();
  } finally {
    AbortSignal.timeout = real;
  }
  return asked;
}

module.exports = { endless, stall, startHttp, withShortDeadlines };
