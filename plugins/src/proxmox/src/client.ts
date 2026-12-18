import fs from 'node:fs';
import https from 'node:https';
import { URL } from 'node:url';

// This plugin used to carry its own copy of the credential crypto. It kept reading every stored
// value as AES-256-CBC after the credentials store moved to authenticated AES-256-GCM, so it
// split gcm:<iv>:<tag>:<ciphertext> on the colon, base64-decoded the literal text gcm into a
// 2-byte buffer and passed it as an IV — Node answered with Invalid initialization vector and
// EVERY proxmox tool was dead for EVERY credential. One canonical implementation, vendored:
// plugins/scripts/creds-crypto-canonical.ts.
import { AUDIT_LOG_PATH, decrypt, ensureDataDir, readCredsStoreFile, withCredsLock } from './creds-crypto';
import { assertApiPath } from './paths';
import type {
  CredentialStore,
  ProxmoxApiEnvelope,
  ProxmoxCredentials,
  ProxmoxTicket,
  RetrievedCredential,
} from './types';

// The canonical loader, shared with the credentials plugin. It refuses an unreadable store instead
// of reading it as empty, so a damaged store surfaces as that error here too, not as every
// credential reported missing.
function loadCredsStore(): CredentialStore {
  return readCredsStoreFile<CredentialStore>();
}

/**
 * Append one audit entry. Returns whether it was actually written.
 *
 * This used to be a bare `catch {}`, the same defect as in the credentials store: under a
 * read-only filesystem grant the operation succeeded and no audit line was written, with nothing
 * anywhere reporting it. It does not throw — an unwritable log must not take Proxmox discovery
 * offline — but it is no longer silent, and the boolean lets a caller fail closed if it is
 * handling something irreversible.
 */
function auditLog(action: string, id: string, type: string): boolean {
  try {
    ensureDataDir();
    const entry = {
      timestamp: new Date().toISOString(),
      action,
      id,
      type,
      pid: process.pid,
    };
    fs.appendFileSync(AUDIT_LOG_PATH, `${JSON.stringify(entry)}\n`);
    return true;
  } catch (error) {
    console.error(
      `[proxmox] AUDIT WRITE FAILED for action='${action}' id='${id}': ` +
        `${error instanceof Error ? error.message : String(error)}. ` +
        `The audit log at ${AUDIT_LOG_PATH} is not recording.`,
    );
    return false;
  }
}

// Under the store lock, so the store and the key it is decrypted with are read as one consistent
// pair even while the credentials plugin is rotating the key in another process.
function getCredential(id: string): RetrievedCredential {
  return withCredsLock(() => getCredentialLocked(id));
}

function getCredentialLocked(id: string): RetrievedCredential {
  const store = loadCredsStore();
  const entry = store[id];
  if (!entry) {
    throw new Error(`Credential '${id}' not found.`);
  }

  auditLog('get', id, entry.type);
  const credential: RetrievedCredential = {
    ...entry,
    id,
  };

  if (entry.password) {
    credential.password = decrypt(entry.password);
  }
  if (entry.apiKey) {
    credential.apiKey = decrypt(entry.apiKey);
  }
  if (entry.sshKey) {
    credential.sshKey = decrypt(entry.sshKey);
  }
  if (entry.oauthToken) {
    credential.oauthToken = decrypt(entry.oauthToken);
  }
  if (entry.certificate) {
    credential.certificate = decrypt(entry.certificate);
  }

  return credential;
}

function listCredentials(): RetrievedCredential[] {
  const store = withCredsLock(loadCredsStore);
  return Object.entries(store).map(([id, entry]) => ({
    ...entry,
    id,
  }));
}

// The realm and the TLS switch are REAL FIELDS on the credential now. They used to be magic
// substrings inside the free-text notes field — undiscoverable, in no schema, and for verify_ssl
// a typo silently meant the opposite of what the operator intended, i.e. VERIFY. The notes
// parsing is kept as a fallback so credentials written before the fields existed keep working,
// but an explicit field always wins.
// EXPORTED FOR TEST, deliberately. The precedence rule here — explicit field beats notes
// fallback beats default — is the whole point of promoting these out of free text, and a test
// that cannot call it would be asserting on a reimplementation rather than on this code.
export function getRealm(credential: RetrievedCredential): string {
  if (credential.realm) {
    return credential.realm;
  }

  const realmMatch = credential.notes?.match(/realm:([^,]+)/i);
  return realmMatch?.[1]?.trim() || 'pam';
}

export function getVerifySsl(credential: RetrievedCredential): boolean {
  if (typeof credential.verify_ssl === 'boolean') {
    return credential.verify_ssl;
  }

  return !credential.notes?.toLowerCase().includes('verify_ssl:false');
}

/**
 * A Proxmox API token identifier is `USER@REALM!TOKENID` — exactly as the Proxmox UI shows it, and
 * exactly what an operator copies out of it. Validated rather than trusted, because a token
 * identifier that is missing its realm or its `!` produces a 401 whose body says nothing useful,
 * and the operator is then debugging Proxmox instead of their own typo.
 */
export function parseProxmoxTokenId(tokenId: string): { user: string; realm: string; name: string } {
  const match = /^([^@!]+)@([^@!]+)!([^@!]+)$/.exec(tokenId.trim());
  if (!match) {
    throw new Error(
      `'${tokenId}' is not a Proxmox API token identifier. Expected USER@REALM!TOKENID, ` +
        `exactly as shown in the Proxmox UI under Datacenter > Permissions > API Tokens ` +
        `(for example: root@pam!mcp-readonly).`,
    );
  }
  return { user: match[1] as string, realm: match[2] as string, name: match[3] as string };
}

function resolveProxmoxCredentials(credentialId: string): ProxmoxCredentials {
  const credential = getCredential(credentialId);
  // Two supported authentications, and they are different PROTOCOLS rather than different
  // strengths of the same one — see ProxmoxCredentials. Anything else is refused by name so the
  // operator learns which types are usable instead of only that theirs is not.
  if (credential.type !== 'password' && credential.type !== 'apiKey') {
    throw new Error(
      `Credential '${credentialId}' has type '${credential.type}', which Proxmox cannot use. ` +
        `Use type 'password' for ticket authentication (username + password), or type 'apiKey' ` +
        `for an API token (username = USER@REALM!TOKENID, apiKey = the token secret).`,
    );
  }

  let hostname: string | undefined;
  let port = 8006;

  if (credential.url) {
    const url = new URL(credential.url);
    hostname = url.hostname;
    port = url.port ? Number.parseInt(url.port, 10) : 8006;
  } else if (credential.customField1) {
    hostname = credential.customField1;
    port = credential.customField2 ? Number.parseInt(credential.customField2, 10) : 8006;
  }

  if (!hostname) {
    throw new Error(`Credential '${credentialId}' is missing a Proxmox hostname or URL.`);
  }

  const result: ProxmoxCredentials = {
    hostname,
    port,
    authMode: credential.type === 'apiKey' ? 'token' : 'ticket',
    realm: getRealm(credential),
    verify_ssl: getVerifySsl(credential),
  };

  if (result.authMode === 'token') {
    // username carries the WHOLE identifier (root@pam!mcp-readonly), because that is the single
    // string Proxmox shows and the operator copies. Splitting it across fields would invent a
    // format nobody else uses, and would make `realm` mean one thing for passwords and another
    // for tokens.
    if (!credential.username) {
      throw new Error(
        `Credential '${credentialId}' is an apiKey credential with no username. For a Proxmox API ` +
          `token the username must be the full token identifier, USER@REALM!TOKENID.`,
      );
    }
    if (!credential.apiKey) {
      throw new Error(`Credential '${credentialId}' is an apiKey credential with no apiKey (the token secret).`);
    }
    // Validate the shape now rather than letting Proxmox answer 401 with an empty body.
    parseProxmoxTokenId(credential.username);
    result.tokenId = credential.username.trim();
    result.tokenSecret = credential.apiKey;
    return result;
  }

  if (credential.username) {
    result.username = credential.username;
  }
  if (credential.password) {
    result.password = credential.password;
  }

  return result;
}

function resolveDefaultCredentialId(): string {
  const candidates = listCredentials().filter((credential) => {
    // Both authentications are first-class now. Leaving apiKey out here would have made token
    // credentials invisible to auto-discovery — usable only by explicitly naming them, which is
    // the kind of half-support that looks like a bug to whoever hits it.
    if (credential.type !== 'password' && credential.type !== 'apiKey') {
      return false;
    }

    const matchesUrl = credential.url?.includes(':8006') ?? false;
    const matchesNotes = credential.notes?.toLowerCase().includes('proxmox') ?? false;
    const matchesId = credential.id.toLowerCase().includes('proxmox');
    return matchesUrl || matchesNotes || matchesId;
  });

  const firstCandidate = candidates[0];
  if (!firstCandidate) {
    throw new Error(
      'No Proxmox credentials found. Use credentials_add with type="password" and url="https://hostname:8006".',
    );
  }

  return firstCandidate.id;
}

// Proxmox answers a bad path with PLAIN TEXT, not JSON — a request to /nodes instead of
// /api2/json/nodes comes back as: no such file /nodes. JSON.parse then throws
//   Unexpected token o, ... is not valid JSON
// and that was the entire error an operator saw: a message about the parser's assumption, with
// no URL, no status code and no body. It is the same failure shape as the IV error fixed in
// d014a6f, and it cost real time to diagnose. Say what was requested and what came back.
/**
 * The sibling of describeNonJsonResponse, for the case where the body parsed FINE and simply
 * carries no ticket.
 *
 * That branch used to throw a bare "Authentication failed: invalid Proxmox ticket response",
 * discarding the status code and the body it had just parsed — while the non-JSON branch three
 * lines below carefully reported both. The asymmetry was the bug: every distinct cause arrived as
 * one indistinguishable sentence.
 *
 * It cost real diagnostic time. Someone auditing this server hit it with a credential holding a
 * Proxmox API TOKEN stored as a password, and had to reason from Proxmox's auth design to explain
 * the failure, because the message itself could not tell them whether the password was wrong, the
 * realm was wrong, or the response was malformed. Worse, the message names the wrong party: it
 * says the RESPONSE was invalid when a 401 means the CREDENTIALS were refused.
 *
 * Reports the username@realm actually presented, because a wrong realm is the most common cause
 * and is invisible otherwise. Never the secret.
 */
export function describeTicketRejection(
  usernameWithRealm: string,
  statusCode: number | undefined,
  body: string,
): Error {
  const snippet = body.trim().slice(0, 200);
  const rejected = statusCode === 401 || statusCode === 403;

  const cause = rejected
    ? `Proxmox REFUSED these credentials (HTTP ${statusCode}). It did not return a ticket.`
    : `Proxmox answered HTTP ${statusCode ?? 'unknown'} with no ticket in the body.`;

  return new Error(
    `Proxmox authentication failed for '${usernameWithRealm}'. ${cause} ` +
      `Body: ${snippet ? snippet : '<empty>'}${body.length > 200 ? '…' : ''}. ` +
      `Common causes: the wrong realm (the realm is part of the identity — root@pam and root@pve ` +
      `are different logins), a wrong password, or an API TOKEN stored as a password. ` +
      `An API token cannot authenticate here: tokens use the PVEAPIToken authorization header, ` +
      `not /access/ticket, and these tools only speak ticket auth.`,
  );
}

/**
 * The parse failure is reported TWICE on purpose, and the two copies are not redundant.
 *
 * Its message is interpolated for the human reading a tool result, and the error object itself is
 * attached as `cause` for anything reading the error programmatically — a logger walking the cause
 * chain, a test, `util.inspect`, which prints `[cause]` under the stack. Interpolation alone
 * flattens a structured error into prose: the SyntaxError's own type, stack and position are gone
 * the moment the string is built, and the offset into the body is often the fastest way to see
 * WHERE a response stopped being JSON (a truncated body versus an HTML error page look identical
 * in a 200-character snippet).
 *
 * eslint's preserve-caught-error does not fire here and never did. That rule catches a bare
 * rethrow that DROPS the caught error; this site never dropped it, it spent it on a string. Same
 * lost diagnostic, different clothes — see this function's git history.
 */
export function describeNonJsonResponse(
  what: string,
  path: string,
  statusCode: number | undefined,
  body: string,
  error: unknown,
): Error {
  const snippet = body.trim().slice(0, 200);
  const parseMessage = error instanceof Error ? error.message : 'could not be parsed';
  return new Error(
    `${what} returned a response that is not JSON (HTTP ${statusCode ?? 'unknown'} from ${path}): ` +
      `${snippet ? snippet : '<empty body>'}${body.length > 200 ? '…' : ''} — ${parseMessage}. ` +
      `A plain-text body here usually means the request path is wrong; the Proxmox API lives ` +
      `under /api2/json.`,
    { cause: error },
  );
}

async function fetchProxmoxTicket(credentials: ProxmoxCredentials): Promise<ProxmoxTicket> {
  return new Promise((resolve, reject) => {
    const username = `${credentials.username ?? ''}@${credentials.realm}`;
    const password = credentials.password ?? '';
    const postData = `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

    const request = https.request(
      {
        hostname: credentials.hostname,
        port: credentials.port,
        path: '/api2/json/access/ticket',
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Content-Length': Buffer.byteLength(postData),
        },
        rejectUnauthorized: credentials.verify_ssl,
      },
      (response) => {
        let body = '';
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        response.on('end', () => {
          try {
            const payload = JSON.parse(body) as ProxmoxApiEnvelope<ProxmoxTicket>;
            if (!payload.data?.ticket) {
              reject(describeTicketRejection(username, response.statusCode, body));
              return;
            }

            resolve(payload.data);
          } catch (error) {
            reject(
              describeNonJsonResponse(
                'Proxmox authentication',
                '/api2/json/access/ticket',
                response.statusCode,
                body,
                error,
              ),
            );
          }
        });
      },
    );

    request.on('error', (error: Error) => {
      reject(new Error(`Auth request failed: ${error.message}`));
    });
    request.write(postData);
    request.end();
  });
}

/**
 * The headers that authenticate one request, for whichever protocol this credential speaks.
 *
 * A token needs no round trip at all: the credential IS the authentication, sent on every request.
 * CSRFPreventionToken is deliberately absent in token mode — it belongs to cookie auth, and
 * Proxmox does not expect it alongside PVEAPIToken.
 */
export function buildAuthHeaders(
  credentials: ProxmoxCredentials,
  ticket: ProxmoxTicket | null,
): Record<string, string> {
  if (credentials.authMode === 'token') {
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `PVEAPIToken=${credentials.tokenId}=${credentials.tokenSecret}`,
    };
  }
  return {
    'Content-Type': 'application/x-www-form-urlencoded',
    Cookie: `PVEAuthCookie=${ticket?.ticket ?? ''}`,
    CSRFPreventionToken: ticket?.CSRFPreventionToken ?? '',
  };
}

/**
 * A Proxmox response whose STATUS says it failed, however cheerful the body looks.
 *
 * Nothing on the data path read response.statusCode. Proxmox answers an unauthorised or forbidden
 * request with valid JSON — typically {"data":null} — so `payload.data ?? payload` resolved
 * happily and every tool returned a normal, isError-absent result. A 401 became "0 nodes" and a
 * 403 became an empty list, which for a discovery tool feeding a CMDB reads as "the cluster is
 * empty" rather than "you were not allowed to look". Token auth makes this sharper, since a
 * SCOPED token is exactly the credential that gets 403 on some paths and 200 on others.
 */
export function describeHttpFailure(path: string, statusCode: number, body: string, authMode: string): Error {
  const snippet = body.trim().slice(0, 200);
  const hint =
    statusCode === 401
      ? authMode === 'token'
        ? ' The API token was rejected — check the token identifier and secret, and that the token has not expired.'
        : ' The ticket was rejected or has expired.'
      : statusCode === 403
        ? ' Authenticated, but not permitted. A scoped API token needs an explicit ACL on this path, and by default a token is further limited by its Privilege Separation setting.'
        : '';
  return new Error(
    `Proxmox API returned HTTP ${statusCode} for ${path}.${hint} Body: ${snippet ? snippet : '<empty>'}` +
      `${body.length > 200 ? '…' : ''}`,
  );
}

export async function proxmoxApiRequest<T>(endpoint: string, credsId?: string): Promise<T> {
  // Checked first, so a refused endpoint costs no credential read, no login and no connection.
  const checkedPath = assertApiPath(endpoint);
  const credentialId = credsId || resolveDefaultCredentialId();
  const credentials = resolveProxmoxCredentials(credentialId);
  // Token auth needs no ticket at all — the credential authenticates every request by itself.
  const ticket = credentials.authMode === 'token' ? null : await fetchProxmoxTicket(credentials);

  return new Promise((resolve, reject) => {
    const url = new URL(checkedPath, `https://${credentials.hostname}:${credentials.port}`);
    const request = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: buildAuthHeaders(credentials, ticket),
        rejectUnauthorized: credentials.verify_ssl,
      },
      (response) => {
        let body = '';
        response.on('data', (chunk: Buffer) => {
          body += chunk.toString();
        });
        response.on('end', () => {
          // STATUS FIRST. A failed request must never be resolved as data, whatever the body
          // parses to — see describeHttpFailure.
          const statusCode = response.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            reject(describeHttpFailure(`${url.pathname}${url.search}`, statusCode, body, credentials.authMode));
            return;
          }

          try {
            const payload = JSON.parse(body) as ProxmoxApiEnvelope<T>;
            if (payload.errors?.length) {
              reject(new Error(`Proxmox API error: ${payload.errors.join(', ')}`));
              return;
            }

            resolve((payload.data ?? payload) as T);
          } catch (error) {
            reject(
              describeNonJsonResponse('Proxmox API', `${url.pathname}${url.search}`, response.statusCode, body, error),
            );
          }
        });
      },
    );

    request.on('error', (error: Error) => {
      reject(new Error(`Proxmox API request failed: ${error.message}`));
    });
    request.end();
  });
}
