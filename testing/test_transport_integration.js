/**
 * Integration smoke test for the typed transport manager with a real MCP server.
 */

const http = require('http');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const {
  startConfiguredTransports,
  stopConfiguredTransports,
  getTransportStatus,
} = require('../dist-ts/src/transports/core/transport-manager.js');
const { boundPort } = require('./helpers/ephemeral');

function buildConfig(modes) {
  return {
    nodeEnv: 'test',
    transportModes: modes,
    // 0 = kernel-assigned, so concurrent suite runs cannot collide. The real
    // number is read back off the listening socket after startup.
    port: 0,
    host: '127.0.0.1',
    pluginsRoot: './plugins',
    dataDir: './data',
    requireSignatures: false,
    allowRuntimeDependencies: true,
    strictCapabilities: false,
    strictIntegrity: false,
    oauth: {
      enabled: false,
      realm: 'test',
      protectedEndpoints: [],
    },
  };
}

function fetchRootPayload(port) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port, path: '/' }, (response) => {
      let body = '';
      response.on('data', (chunk) => {
        body += chunk;
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(body));
        } catch (error) {
          reject(error);
        }
      });
    });

    request.on('error', reject);
    request.end();
  });
}

async function main() {
  const createServer = async () => new McpServer({
    name: 'typed-transport-integration',
    version: '1.0.0',
  });

  const config = buildConfig(['http']);
  const { results, managed } = await startConfiguredTransports({ create: createServer }, config);

  try {
    const httpStarted = results.transports.some(
      (transport) => transport.mode === 'http' && transport.started
    );

    if (!httpStarted) {
      throw new Error('Expected HTTP transport to start with real MCP server');
    }

    // The transport is asked for port 0, so what it reports must be the port the
    // kernel assigned, not the configured value. "listening on 127.0.0.1:0"
    // names a port nothing can connect to, and this is the only place a caller
    // or an operator reading the log would learn the real one.
    const port = boundPort(managed);
    const httpDetails = results.transports.find((transport) => transport.mode === 'http')?.details ?? '';
    if (!httpDetails.endsWith(`:${port}`)) {
      throw new Error(
        `Start result must report the port actually bound (${port}), got: ${JSON.stringify(httpDetails)}`,
      );
    }

    const status = getTransportStatus(config, managed);
    const rootPayload = await fetchRootPayload(port);

    if (!status.active.includes('http')) {
      throw new Error('Expected HTTP transport to be active');
    }

    if (rootPayload.service !== 'MCP Open Discovery 3.0 Server') {
      throw new Error(`Unexpected root payload service value: ${rootPayload.service}`);
    }

    console.log('Integration results:', JSON.stringify(results));
    console.log('Integration status:', JSON.stringify(status));
    console.log('Root payload:', JSON.stringify(rootPayload));
    console.log('PASS test_transport_integration');
  } finally {
    await stopConfiguredTransports(managed);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});