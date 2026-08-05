import fs from 'node:fs';
import https from 'node:https';
import { URL } from 'node:url';

// This plugin used to carry its own copy of the credential crypto. It kept reading every stored
// value as AES-256-CBC after the credentials store moved to authenticated AES-256-GCM, so it
// split gcm:<iv>:<tag>:<ciphertext> on the colon, base64-decoded the literal text gcm into a
// 2-byte buffer and passed it as an IV — Node answered with Invalid initialization vector and
// EVERY proxmox tool was dead for EVERY credential. One canonical implementation, vendored:
// plugins/scripts/creds-crypto-canonical.ts.
import { AUDIT_LOG_PATH, CREDS_STORE_PATH, decrypt, ensureDataDir } from './creds-crypto';
import type {
  CredentialStore,
  ProxmoxApiEnvelope,
  ProxmoxCredentials,
  ProxmoxTicket,
  RetrievedCredential,
} from './types';

function loadCredsStore(): CredentialStore {
  if (!fs.existsSync(CREDS_STORE_PATH)) {
    return {};
  }

  try {
    return JSON.parse(fs.readFileSync(CREDS_STORE_PATH, 'utf8')) as CredentialStore;
  } catch {
    return {};
  }
}

function auditLog(action: string, id: string, type: string): void {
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
  } catch {
  }
}

function getCredential(id: string): RetrievedCredential {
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
  const store = loadCredsStore();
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

function resolveProxmoxCredentials(credentialId: string): ProxmoxCredentials {
  const credential = getCredential(credentialId);
  if (credential.type !== 'password') {
    throw new Error(`Credential '${credentialId}' is not a password-type credential.`);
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
    realm: getRealm(credential),
    verify_ssl: getVerifySsl(credential),
  };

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
    if (credential.type !== 'password') {
      return false;
    }

    const matchesUrl = credential.url?.includes(':8006') ?? false;
    const matchesNotes = credential.notes?.toLowerCase().includes('proxmox') ?? false;
    const matchesId = credential.id.toLowerCase().includes('proxmox');
    return matchesUrl || matchesNotes || matchesId;
  });

  const firstCandidate = candidates[0];
  if (!firstCandidate) {
    throw new Error('No Proxmox credentials found. Use credentials_add with type="password" and url="https://hostname:8006".');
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

export async function proxmoxApiRequest<T>(endpoint: string, credsId?: string): Promise<T> {
  const credentialId = credsId || resolveDefaultCredentialId();
  const credentials = resolveProxmoxCredentials(credentialId);
  const ticket = await fetchProxmoxTicket(credentials);

  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, `https://${credentials.hostname}:${credentials.port}`);
    const request = https.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: 'GET',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `PVEAuthCookie=${ticket.ticket}`,
          CSRFPreventionToken: ticket.CSRFPreventionToken ?? '',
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
            const payload = JSON.parse(body) as ProxmoxApiEnvelope<T>;
            if (payload.errors?.length) {
              reject(new Error(`Proxmox API error: ${payload.errors.join(', ')}`));
              return;
            }

            resolve((payload.data ?? payload) as T);
          } catch (error) {
            reject(
              describeNonJsonResponse(
                'Proxmox API',
                `${url.pathname}${url.search}`,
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
      reject(new Error(`Proxmox API request failed: ${error.message}`));
    });
    request.end();
  });
}