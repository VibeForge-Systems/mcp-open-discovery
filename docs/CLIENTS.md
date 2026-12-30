# Connecting a client

MCP Open Discovery serves MCP over three transports. A client uses one of them, and every
connection is served the same tools, whichever transport it arrives on.

| Transport | How the client reaches the server                           | Suits                                                       |
| --------- | ----------------------------------------------------------- | ----------------------------------------------------------- |
| stdio     | it launches `node` on the built server and owns the process | a client on the same machine as a checkout                  |
| HTTP      | it sends requests to `/mcp` on a running server             | a server that is already running, on this machine or remote |
| AMQP      | it publishes requests through the server's message broker   | clients that integrate through an AMQP broker               |

The server has to be built or running first: see [From source](INSTALL.md#from-source),
[Docker Compose](INSTALL.md#docker-compose) or [Ubuntu with systemd](INSTALL.md#ubuntu-with-systemd).
The protocol versions it negotiates are listed under
[Protocol Versions](TRANSPORT_ARCHITECTURE.md#protocol-versions). When a step below does not give
the result it describes, see [Troubleshooting](TROUBLESHOOTING.md). The
[quick reference](QUICK_REFERENCE.md) has the start commands and `curl` checks on one page.

## stdio

The client starts the server as a child process and exchanges JSON-RPC with it over standard input
and standard output. Many clients, Claude Code and Claude Desktop among them, take the entry in
this shape, under an `mcpServers` key:

```json
{
  "mcpServers": {
    "open-discovery": {
      "command": "node",
      "args": ["--disable-sigusr1", "/path/to/mcp-open-discovery/dist-ts/src/main.js"],
      "env": { "TRANSPORT_MODE": "stdio" }
    }
  }
}
```

Where the entry goes depends on the client:

- **Claude Code** reads a project's shared servers from `.mcp.json` at the project root. This
  command writes the same entry there; without `--scope project`, `claude mcp add` keeps the entry
  in its local scope, private to you in that project, and writes no `.mcp.json`:

  ```bash
  claude mcp add --scope project --env TRANSPORT_MODE=stdio --transport stdio open-discovery \
    -- node --disable-sigusr1 /path/to/mcp-open-discovery/dist-ts/src/main.js
  ```

- **Claude Desktop** reads `claude_desktop_config.json`, in `~/Library/Application Support/Claude/`
  on macOS, in `%APPDATA%\Claude\` on Windows, and in `~/.config/Claude/` on Linux. It reads the
  file when it starts, so quit it fully and start it again after an edit: closing its window leaves
  it running with the old configuration.
- **VS Code** reads `.vscode/mcp.json` in the workspace, and an `mcp.json` in the user profile,
  which the **MCP: Open User Configuration** command opens. It keeps its entries under a `servers`
  key instead of `mcpServers`, and each stdio entry also needs `"type": "stdio"`:

  ```json
  {
    "servers": {
      "open-discovery": {
        "type": "stdio",
        "command": "node",
        "args": ["--disable-sigusr1", "/path/to/mcp-open-discovery/dist-ts/src/main.js"],
        "env": { "TRANSPORT_MODE": "stdio" }
      }
    }
  }
  ```

- **Other clients** that use the `mcpServers` shape take the same entry in their own configuration
  file.

The entry follows these rules:

- **Set `TRANSPORT_MODE` to `stdio`.** Unset, a server outside a container serves stdio only, so
  the line states the default. It also keeps the server on stdio where the default is different: a
  client that itself runs in a container, such as a toolbox that sets `container`, would otherwise
  start the server on HTTP and AMQP and never answer on stdio.
  [`TRANSPORT_MODE`](ENVIRONMENT_VARIABLES.md#core-runtime) lists the values.
- **Launch `node` on `dist-ts/src/main.js`, not an npm script.** Standard output carries JSON-RPC
  and nothing else, and npm prints its script banner there; `npm run start:stdio` also compiles the
  runtime before it starts. A wrapper script that prints anything to standard output breaks the
  connection the same way. The server writes its own log to standard error.
  [Never Write To Stdout](PLUGIN_AUTHORING.md#never-write-to-stdout) states the same rule for
  plugin code.
- **Keep `--disable-sigusr1` in front of the path.** It stops Node opening its debugger when the
  process gets a `SIGUSR1`, which a plugin in the sandbox child can send
  ([Signals](PLUGIN_SANDBOXING.md#signals)). A server started without it protects itself and logs a
  warning, except on Windows, where it starts without the plugins it would route.
- **Give `args` the absolute path to `dist-ts/src/main.js`.** The server needs no working directory:
  it finds its own tree from where that file is.
  [Paths and the working directory](ENVIRONMENT_VARIABLES.md#paths-and-the-working-directory) lists
  the settings a working directory still affects.
- **Give `command` the absolute path to `node` when the client does not inherit the shell's
  `PATH`.** That is common for desktop applications, and for a `node` installed by a version
  manager. `command -v node` prints the path in a POSIX shell, and `where node` in a Windows command
  prompt. That `node` must meet the version in [Requirements](INSTALL.md#requirements).
- **On Windows, write paths with forward slashes or doubled backslashes.** JSON reads a single
  backslash as an escape.
- **Put every variable the server should see in `env`.** A client does not necessarily pass its
  own environment through. The stdio client in the MCP TypeScript SDK, for one, passes the server
  only a few of its variables, such as `HOME` and `PATH`, plus those named in `env`.
  [Environment variables](ENVIRONMENT_VARIABLES.md) defines every variable the server reads.
- **Each client that launches the server runs a server of its own.** Claude Desktop and Claude Code
  both launching one checkout's server run two servers on its `DATA_DIR`, and two servers on one
  `DATA_DIR` do not stay in step ([Where server state lives](#where-server-state-lives)). To give
  several clients one store, run one server and connect each client to it over [HTTP](#http).

### Where server state lives

A client-launched server keeps its state where [Where state goes](INSTALL.md#where-state-goes)
says: inside the checkout, unless `DATA_DIR` and `PLUGINS_ROOT` name other directories. Set both in
`env` when the client runs as a user who cannot write to the checkout.

Every client of one server shares its state: what one stores with the memory or credentials tools,
any other client of that server reads, changes and can clear, on every transport.

A stdio server is its own process. It shares no credentials, memory or installed plugins with an
HTTP service on the same host unless both use the same directories, as two servers started from one
checkout with the defaults do. Two running servers on one `DATA_DIR` do not stay in step:
memory-cmdb reads its database once, at its first use, so neither server sees what the other stores
later, and a merge starts from its own copy of that key and replaces the other's newer value ([What
the server keeps](OPERATIONS.md#what-the-server-keeps) says when memory-cmdb saves). To work with the state of a server that is already running, connect to that server over
HTTP.

## HTTP

The server serves MCP over Streamable HTTP at `/mcp`, by default on port 6270
([`HTTP_PORT`](ENVIRONMENT_VARIABLES.md#core-runtime)). A server started from the
[Docker Compose](INSTALL.md#docker-compose) stack serves only this transport unless its
`TRANSPORT_MODE` is changed. The older HTTP+SSE transport, with its separate `/sse` endpoint, is not
served.

A client entry needs the URL. This is the shape Claude Code reads from `.mcp.json`:

```json
{
  "mcpServers": {
    "open-discovery": {
      "type": "http",
      "url": "http://127.0.0.1:6270/mcp"
    }
  }
}
```

`claude mcp add --scope project --transport http open-discovery http://127.0.0.1:6270/mcp` writes it
there from the command line. VS Code takes the same `type` and `url`, under the `servers` key of
`.vscode/mcp.json`. Other clients name these fields their own way. For a server on another
machine, put its address in place of `127.0.0.1`, such as `https://mcp.example.com/mcp` behind a TLS
proxy.

### Sessions and one-shot requests

A session client sends `initialize` with `Accept: application/json, text/event-stream`, then sends
the `Mcp-Session-Id` header from that response on every later request, and ends the session with
`DELETE /mcp`. A `404` `Session not found` means the session has ended, after an hour unused by default
or a server restart: send `initialize` again, without the header. A client that sends one JSON-RPC request without a session id gets an answer to that
request alone. [HTTP Client Compatibility](TRANSPORT_ARCHITECTURE.md#http-client-compatibility) sets
out what each kind of client gets, including one-shot and browser clients, response framing,
notifications, proxies and error bodies.

The session below opens, lists the tools and closes, with `curl`:

```bash
MCP=http://127.0.0.1:6270/mcp

SESSION=$(curl -s -D - -o /dev/null -X POST "$MCP" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl-check","version":"1.0.0"}}}' \
  | tr -d '\r' | awk 'tolower($1) == "mcp-session-id:" { print $2 }')

curl -s -X POST "$MCP" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SESSION" \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -s -X POST "$MCP" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Mcp-Session-Id: $SESSION" \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

curl -s -X DELETE "$MCP" -H "Mcp-Session-Id: $SESSION"
```

The notification is answered `202` with no body, and the `tools/list` answer is an `event: message`
frame whose `data:` line holds the result.

### With OAuth on

When the server enforces OAuth, every request to `/mcp` carries an access token in an
`Authorization: Bearer <token>` header, and a request without an accepted token is answered `401`,
or `403` when the token lacks the scope the server requires.
[What the server is, and what it is not](OAUTH_DEPLOYMENT.md#what-the-server-is-and-what-it-is-not)
says what the server checks in a token.

- **A client that implements MCP authorization** finds the authorization server from the metadata
  the server publishes ([What it publishes](OAUTH_DEPLOYMENT.md#what-it-publishes)) and registers
  itself with it. The realm side of that is under
  [MCP client onboarding](KEYCLOAK_PRODUCTION.md#mcp-client-onboarding-dynamic-client-registration).
- **A client that takes a fixed header** is given a token obtained beforehand, as in
  [Getting a token](OAUTH_DEPLOYMENT.md#getting-a-token). Claude Code takes one in a `headers`
  field beside `url`, and expands `${OD_TOKEN}` there from the client's own environment:

  ```json
  {
    "mcpServers": {
      "open-discovery": {
        "type": "http",
        "url": "https://mcp.example.com/mcp",
        "headers": { "Authorization": "Bearer ${OD_TOKEN}" }
      }
    }
  }
  ```

  VS Code takes the same `headers` field, and expands `${env:OD_TOKEN}` there. With `curl`, add
  `-H "Authorization: Bearer $TOKEN"` to each request above.

OAuth applies to the HTTP transport only
([OAuth Integration](TRANSPORT_ARCHITECTURE.md#oauth-integration)). Before the port is reachable
from an untrusted network, or from a browser that may open untrusted pages, read
[Security Model and Operator Responsibilities](../SECURITY.md#security-model-and-operator-responsibilities).

## AMQP

Over AMQP the client and the server never connect to each other. Both connect to one broker; the
client publishes each request to the server's exchange and reads the answer from a reply queue of
its own.

The server serves AMQP only when `TRANSPORT_MODE` selects `amqp` and `AMQP_ENABLED` is not off.
`npm run start:amqp` starts HTTP plus AMQP. [AMQP Transport](ENVIRONMENT_VARIABLES.md#amqp-transport)
defines the broker URL, exchange and queue variables, and
[Docker Compose](INSTALL.md#docker-compose) and [Ubuntu with systemd](INSTALL.md#ubuntu-with-systemd)
cover running a broker beside the server.

A client needs:

- **The broker** named in the server's `AMQP_URL`, at an address the client can reach, and an
  account on it.
- **The exchange.** The client's `exchangeName` is the server's `AMQP_EXCHANGE`. A request
  published on any other exchange reaches no server and is never answered.
- **The queue prefix.** The client transport requires a `serverQueuePrefix`; give it the server's
  `AMQP_QUEUE_PREFIX`. Requests are routed by the exchange, not by this prefix.
- **A transport.** The server's own transport is the `@vibeforge-systems/amqp-mcp-transport`
  package from npm, version 1.5.0, which `package.json` pins exactly. Its `AMQPClientTransport`
  works with the MCP TypeScript SDK's `Client`. The package is an ES module, needs Node.js 22 or
  later, and takes `@modelcontextprotocol/sdk` as a peer dependency (`>=1.17.1 <2`):

  ```bash
  npm install @vibeforge-systems/amqp-mcp-transport@1.5.0 @modelcontextprotocol/sdk
  ```

  From 1.3.0 the client publishes each request `mandatory: true`, so a request that reaches no
  server, such as one sent to the wrong exchange, fails at once with JSON-RPC error `-32000` and
  `data.reason: "no-route"`, instead of waiting for the SDK's request timeout. From 1.5.0,
  `client.connect()` performs the `initialize` handshake, so `getServerVersion()` and
  `getServerCapabilities()` answer. It also fails the same way when no server is bound: start the
  server first, or retry the connect. Also from 1.5.0, a cancellation (an SDK request timeout or
  abort) reaches the server and stops the call; an older client's cancellation is ignored
  ([operating notes](AMQP_SESSION_MODEL.md#8-operating-notes)).

A minimal client, saved as `check.mjs`:

```js
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { AMQPClientTransport } from '@vibeforge-systems/amqp-mcp-transport';

const transport = new AMQPClientTransport({
  amqpUrl: process.env.AMQP_URL,
  exchangeName: process.env.AMQP_EXCHANGE,
  serverQueuePrefix: process.env.AMQP_QUEUE_PREFIX,
});
const client = new Client({ name: 'amqp-check', version: '1.0.0' });

await client.connect(transport);
const { tools } = await client.listTools();
console.log(`${tools.length} tools`);
await client.close();
```

Run it with `AMQP_URL`, `AMQP_EXCHANGE` and `AMQP_QUEUE_PREFIX` set to the server's values, and it
prints how many tools the server serves.

AMQP has a session model of its own. What a client can rely on over it, and what it cannot, is the
extension contract, §6 of [the AMQP transport contract](AMQP_SESSION_MODEL.md), and its
[operating notes](AMQP_SESSION_MODEL.md#8-operating-notes) say what an uncorrelated request and a
cancellation do. A client in another language publishes requests as §6 and the names on the broker
in the operating notes describe. The AMQP transport has no token check, so the broker account is
the access control
([Security Model and Operator Responsibilities](../SECURITY.md#security-model-and-operator-responsibilities)).

## Checking the connection

Every transport serves the same tool list: the tools of every active plugin, plus two the server
registers itself, `mcp_od_claims_pending` and `mcp_od_claims_assert`. Those two are present on
every connection whatever the configuration, so a `tools/list` that returns only them means no
plugin is serving
([Troubleshooting](TROUBLESHOOTING.md#some-plugins-tools-are-missing-from-the-tool-list)).
Count the tools with `tools/list`. The checks below that count tools use `jq`.

**stdio.** From a POSIX shell, the three messages below initialize a server, list its tools and
close standard input, after which the server exits:

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"stdio-check","version":"1.0.0"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' \
  | TRANSPORT_MODE=stdio node --disable-sigusr1 /path/to/mcp-open-discovery/dist-ts/src/main.js 2>/dev/null \
  | jq 'select(.id == 2) | .result.tools | length'
```

It prints the number of tools. Without the `jq` line, the output is one JSON-RPC message per line: a
log notification, the `initialize` result, whose `serverInfo.version` is the server's version, and
the `tools/list` result, which runs to many kilobytes on one line. Drop `2>/dev/null` to see the
server's log; it ends with `Typed MCP Open Discovery runtime started`, with `transportModes`
`["stdio"]`. In a client, check the client's own server list: in Claude Code, `/mcp` shows whether
the server is connected.

**HTTP.** `GET /health` answers without a token, with OAuth on or off:

```bash
curl -s http://127.0.0.1:6270/health
```

A running server answers with `"status":"healthy"`, its `version`, and a `registry` field that
counts the active plugins and tools; [`GET /health`](OPERATIONS.md#get-health) lists every field.
A one-shot request then counts the tools a client is served, normally `registry.activeTools` plus
two:

```bash
curl -s -X POST http://127.0.0.1:6270/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | sed -n 's/^data: //p' | jq '.result.tools | length'
```

With OAuth on, add the `Authorization` header to the second request.

**AMQP.** On a server that also runs HTTP, the `amqp` field of `/health` shows `"connected":true`
once the server holds a broker connection. The client in [AMQP](#amqp) then prints the same count
as the HTTP check.
