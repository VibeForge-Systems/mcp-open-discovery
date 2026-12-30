import { URL } from 'node:url';

// This plugin used to carry its own copy of the credential crypto. It kept reading every stored
// value as AES-256-CBC after the credentials store moved to authenticated AES-256-GCM, so it
// split gcm:<iv>:<tag>:<ciphertext> on the colon, base64-decoded the literal text gcm into a
// 2-byte buffer and passed it as an IV — Node answered with Invalid initialization vector and
// EVERY proxmox tool was dead for EVERY credential. One canonical implementation, vendored:
// plugins/scripts/creds-crypto-canonical.ts.
import {
  PROXMOX_PORT,
  appendCredsAudit,
  assertCredsRecordIntact,
  credsEntries,
  openCredsSecret,
  ownCredsEntry,
  readCredsStoreFile,
  saysProxmox,
  statedPort,
  withCredsLock,
} from './creds-crypto';
import { CALL_DEADLINE_MS, sendRequest } from './http';
import { assertApiPath } from './paths';
import { MIN_LENGTH_IN_DATA, redactForError, redactInData } from './redact';
import type {
  CredentialStore,
  ProxmoxApiEnvelope,
  ProxmoxCredentials,
  ProxmoxTicket,
  StoredCredentialEntry,
} from './types';

// The canonical loader, shared with the credentials plugin. It refuses an unreadable store instead
// of reading it as empty, so a damaged store surfaces as that error here too, not as every
// credential reported missing.
function loadCredsStore(): CredentialStore {
  return readCredsStoreFile<CredentialStore>();
}

// The realm and the TLS switch are fields on the credential. They used to be read out of the
// free-text notes here; the store loader now turns such a marker in an old record into the field
// (adoptLegacyNotesMarkers in creds-crypto.ts), so that the credentials tools show the same setting
// this plugin applies, and nothing written into the notes today changes either.
export function getRealm(credential: Pick<StoredCredentialEntry, 'realm'>): string {
  return credential.realm || 'pam';
}

export function getVerifySsl(credential: Pick<StoredCredentialEntry, 'verify_ssl'>): boolean {
  return credential.verify_ssl !== false;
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

/** An id as a message quotes it. A caller can ask for an id of any length. */
function shown(id: string): string {
  return id.length > 128 ? `${id.slice(0, 128)}…` : id;
}

function parseUrl(value: string | undefined): URL | undefined {
  try {
    return value ? new URL(value) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a record is for Proxmox: it names port 8006, or its id or notes say so. Any other secret
 * was stored for something else, and must not be presented to whatever answers there.
 */
function isForProxmox(id: string, entry: StoredCredentialEntry): boolean {
  const port = entry.url ? statedPort(entry.url) : Number(entry.customField2 || Number.NaN);
  return port === PROXMOX_PORT || saysProxmox(id, entry.notes);
}

/** The host and port this credential is for. */
function destinationOf(id: string, entry: StoredCredentialEntry): { hostname: string; port: number } {
  if (!isForProxmox(id, entry)) {
    throw new Error(
      `Credential '${shown(id)}' does not say that it is for Proxmox. With mcp_od_credentials_update, name port ` +
        `8006 in its url (https://hostname:8006). For Proxmox behind another port, name that port in the url and ` +
        `put the word proxmox in the notes.`,
    );
  }
  if (entry.url) {
    const url = parseUrl(entry.url);
    if (!url?.hostname) {
      throw new Error(`Credential '${shown(id)}' has a url that names no host. Expected https://hostname:8006.`);
    }
    // Node connects to the bare address; only a URL writes an IPv6 address in brackets.
    return { hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'), port: statedPort(entry.url) ?? PROXMOX_PORT };
  }

  // Records from before the url field.
  const hostname = entry.customField1?.trim();
  if (!hostname) {
    throw new Error(`Credential '${shown(id)}' is missing a Proxmox hostname or URL.`);
  }
  const port = entry.customField2 ? Number(entry.customField2) : PROXMOX_PORT;
  if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$/.test(hostname)) {
    throw new Error(`Credential '${shown(id)}' has a customField1 that is not a host name.`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Credential '${shown(id)}' has a customField2 that is not a port number.`);
  }
  return { hostname, port };
}

function originOf(credentials: { hostname: string; port: number }): string {
  const host = credentials.hostname.includes(':') ? `[${credentials.hostname}]` : credentials.hostname;
  return `https://${host}:${credentials.port}`;
}

/** A login ready to use, and what tells a cached ticket for it from one for anything else. */
interface ResolvedLogin {
  id: string;
  fingerprint: string;
  credentials: ProxmoxCredentials;
}

/**
 * Read one credential for one call, and record that it is about to be used.
 *
 * Everything that needs no secret is checked first. Then the use is logged, with who asked and where
 * the secret goes, and only then is the secret decrypted. A use that cannot be logged is refused:
 * once the secret has left the server nothing can take it back.
 *
 * Under the store lock, so the store and the key it is decrypted with are read as one consistent
 * pair even while the credentials plugin is rotating the key in another process.
 */
function resolveLogin(credsId: string | undefined, request: string, actor: string): Promise<ResolvedLogin> {
  return withCredsLock(() => {
    let id = credsId;
    let type = 'unknown';
    let outcome = 'refused';
    try {
      const store = loadCredsStore();
      if (!id) {
        outcome = 'no-default';
        id = resolveDefaultCredentialId(store);
        outcome = 'refused';
      }
      const entry = ownCredsEntry(store, id);
      if (!entry) {
        outcome = 'not-found';
        throw new Error(`Credential '${shown(id)}' not found.`);
      }
      outcome = 'unverified';
      assertCredsRecordIntact(store, id, entry);
      outcome = 'refused';
      type = entry.type;
      return useEntry(store, id, entry, request, actor);
    } catch (error) {
      appendCredsAudit({ action: 'use', id: id || 'NONE', type, actor, plugin: 'proxmox', outcome, request });
      throw error;
    }
  });
}

/** Record the use of this entry, and only then decrypt it. */
function useEntry(
  store: CredentialStore,
  id: string,
  entry: StoredCredentialEntry,
  request: string,
  actor: string,
): ResolvedLogin {
  const result = describeLogin(id, entry);
  const audited = appendCredsAudit({
    action: 'use',
    id,
    type: entry.type,
    actor,
    plugin: 'proxmox',
    destination: originOf(result),
    verify_ssl: result.verify_ssl,
    request,
  });
  if (!audited) {
    throw new Error(
      `Refusing to use credential '${shown(id)}': the audit log could not be written, and a secret must not ` +
        `be sent anywhere unrecorded. Check write access to the data directory.`,
    );
  }

  if (result.authMode === 'token') {
    const secret = openCredsSecret(store, id, entry, 'apiKey');
    if (secret !== undefined) {
      result.tokenSecret = secret;
    }
  } else {
    const secret = openCredsSecret(store, id, entry, 'password');
    if (secret !== undefined) {
      result.password = secret;
    }
  }

  return {
    id,
    fingerprint: JSON.stringify([
      entry.createdAt,
      entry.updatedAt,
      originOf(result),
      result.username,
      result.realm,
      result.verify_ssl,
    ]),
    credentials: result,
  };
}

/** What a stored record says about the login, without its secret. Throws if it cannot be used. */
function describeLogin(id: string, credential: StoredCredentialEntry): ProxmoxCredentials {
  // Two supported authentications, and they are different PROTOCOLS rather than different
  // strengths of the same one — see ProxmoxCredentials. Anything else is refused by name so the
  // operator learns which types are usable instead of only that theirs is not.
  if (credential.type !== 'password' && credential.type !== 'apiKey') {
    throw new Error(
      `Credential '${shown(id)}' has type '${credential.type}', which Proxmox cannot use. ` +
        `Use type 'password' for ticket authentication (username + password), or type 'apiKey' ` +
        `for an API token (username = USER@REALM!TOKENID, apiKey = the token secret).`,
    );
  }

  const result: ProxmoxCredentials = {
    ...destinationOf(id, credential),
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
        `Credential '${shown(id)}' is an apiKey credential with no username. For a Proxmox API ` +
          `token the username must be the full token identifier, USER@REALM!TOKENID.`,
      );
    }
    if (!credential.apiKey) {
      throw new Error(`Credential '${shown(id)}' is an apiKey credential with no apiKey (the token secret).`);
    }
    // Validate the shape now rather than letting Proxmox answer 401 with an empty body.
    parseProxmoxTokenId(credential.username);
    result.tokenId = credential.username.trim();
    return result;
  }

  if (credential.username) {
    result.username = credential.username;
  }
  return result;
}

/** How many ids an ambiguity error lists. */
const MAX_LISTED_IDS = 20;

/**
 * The credential to use when the caller names none: the only one that is for Proxmox.
 *
 * With more than one, picking any would let whoever adds a credential decide where the next call
 * goes, so the caller has to choose.
 */
function resolveDefaultCredentialId(store: CredentialStore): string {
  const candidates = credsEntries(store)
    .filter(
      ([id, entry]) =>
        // Both authentications are first-class. Leaving apiKey out here would make token credentials
        // usable only by naming them.
        (entry.type === 'password' || entry.type === 'apiKey') && isForProxmox(id, entry),
    )
    .map(([id]) => id)
    .sort();

  const [first] = candidates;
  if (first === undefined) {
    throw new Error(
      'No Proxmox credentials found. Use mcp_od_credentials_add with type="password" and url="https://hostname:8006".',
    );
  }
  if (candidates.length > 1) {
    const listed = candidates.slice(0, MAX_LISTED_IDS).map((id) => JSON.stringify(shown(id)));
    const more = candidates.length > MAX_LISTED_IDS ? `, and ${candidates.length - MAX_LISTED_IDS} more` : '';
    throw new Error(
      `${candidates.length} stored credentials are for Proxmox. Pass creds_id to choose one: ${listed.join(', ')}${more}.`,
    );
  }
  return first;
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

/** The secrets a request for this login can carry, all of which must stay out of what comes back. */
function secretsOf(credentials: ProxmoxCredentials, ticket: ProxmoxTicket | null): string[] {
  return [credentials.password, credentials.tokenSecret, ticket?.ticket, ticket?.CSRFPreventionToken].filter(
    (value): value is string => Boolean(value),
  );
}

/**
 * The error JSON.parse gives for the body WITHOUT its secrets. Its message quotes the text around
 * the bad character, so the error for the original body can hold part of a secret.
 */
function parseErrorFor(safeBody: string): Error {
  try {
    JSON.parse(safeBody);
  } catch (error) {
    return error as Error;
  }
  return new SyntaxError('could not be parsed');
}

function requestFailure(what: string, error: unknown, secrets: string[]): Error {
  return new Error(`${what}: ${redactForError(error instanceof Error ? error.message : String(error), secrets)}`);
}

const TICKET_PATH = '/api2/json/access/ticket';

async function fetchProxmoxTicket(credentials: ProxmoxCredentials, deadlineAt: number): Promise<ProxmoxTicket> {
  const username = `${credentials.username ?? ''}@${credentials.realm}`;
  const password = credentials.password ?? '';
  const secrets = secretsOf(credentials, null);
  const postData = `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

  const reply = await sendRequest(
    {
      hostname: credentials.hostname,
      port: credentials.port,
      path: TICKET_PATH,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(postData),
      },
      rejectUnauthorized: credentials.verify_ssl,
    },
    postData,
    deadlineAt,
  ).catch((error: unknown) => {
    throw requestFailure('Auth request failed', error, secrets);
  });

  let ticket: ProxmoxTicket | undefined;
  try {
    ticket = (JSON.parse(reply.body) as ProxmoxApiEnvelope<ProxmoxTicket> | null)?.data;
  } catch {
    const safeBody = redactForError(reply.body, secrets);
    throw describeNonJsonResponse(
      'Proxmox authentication',
      TICKET_PATH,
      reply.statusCode,
      safeBody,
      parseErrorFor(safeBody),
    );
  }
  if (typeof ticket?.ticket !== 'string' || !ticket.ticket) {
    throw describeTicketRejection(username, reply.statusCode, redactForError(reply.body, secrets));
  }
  if (!isHeaderToken(ticket.ticket)) {
    throw new Error('Proxmox authentication returned a ticket that cannot be sent back in a header.');
  }
  // Proxmox asks for this one only with a request that changes something, and nothing here does.
  const csrf = ticket.CSRFPreventionToken;
  return { ticket: ticket.ticket, ...(isHeaderToken(csrf) ? { CSRFPreventionToken: csrf } : {}) };
}

/**
 * The server chooses these values. They go into a header, and are searched for in every answer, so
 * they have to be printable, and neither so short that they match everywhere nor any length at all.
 */
function isHeaderToken(value: unknown): value is string {
  return typeof value === 'string' && value.length >= MIN_LENGTH_IN_DATA && /^[\x21-\x7e]{1,8192}$/.test(value);
}

// ---------------------------------------------------------------------------------------------
// Tickets are reused for a short while, so that the password is not sent with every call.
// ---------------------------------------------------------------------------------------------

/** Proxmox honours a ticket for two hours. */
export const TICKET_REUSE_MS = 10 * 60 * 1000;

interface CachedTicket {
  fingerprint: string;
  ticket: ProxmoxTicket;
  expiresAt: number;
}

// One per credential id. The fingerprint changes with every update of the credential, and holds
// nothing secret. The credential itself is read for every call, so a removed one is not found
// whatever is cached here.
const ticketCache = new Map<string, CachedTicket>();

// Logins under way, so that calls made together log in once.
const pendingLogins = new Map<string, Promise<ProxmoxTicket>>();

/** Forget every ticket. For tests. */
export function clearTicketCache(): void {
  ticketCache.clear();
  pendingLogins.clear();
}

function cachedTicket(login: ResolvedLogin): ProxmoxTicket | null {
  const cached = ticketCache.get(login.id);
  return cached && cached.fingerprint === login.fingerprint && cached.expiresAt > Date.now() ? cached.ticket : null;
}

function logIn(login: ResolvedLogin, deadlineAt: number): Promise<ProxmoxTicket> {
  const key = JSON.stringify([login.id, login.fingerprint]);
  const pending = pendingLogins.get(key);
  if (pending) {
    return pending;
  }
  const started = logInOnce(login, deadlineAt).finally(() => pendingLogins.delete(key));
  pendingLogins.set(key, started);
  return started;
}

async function logInOnce(login: ResolvedLogin, deadlineAt: number): Promise<ProxmoxTicket> {
  const ticket = await fetchProxmoxTicket(login.credentials, deadlineAt);
  const now = Date.now();
  for (const [id, cached] of ticketCache) {
    if (cached.expiresAt <= now) {
      ticketCache.delete(id);
    }
  }
  ticketCache.set(login.id, { fingerprint: login.fingerprint, ticket, expiresAt: now + TICKET_REUSE_MS });
  return ticket;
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

function dropTicket(login: ResolvedLogin, ticket: ProxmoxTicket): void {
  if (ticketCache.get(login.id)?.ticket === ticket) {
    ticketCache.delete(login.id);
  }
}

/** `actor` is who asked, as actorFrom in caller.ts names them, for the audit log. */
export async function proxmoxApiRequest<T>(endpoint: string, credsId?: string, actor = 'unknown'): Promise<T> {
  // Checked first, so a refused endpoint costs no credential read, no login and no connection.
  const path = assertApiPath(endpoint);
  const login = await resolveLogin(credsId, path, actor);
  const { credentials } = login;
  const deadlineAt = Date.now() + CALL_DEADLINE_MS;

  const get = (ticket: ProxmoxTicket | null) =>
    sendRequest(
      {
        hostname: credentials.hostname,
        port: credentials.port,
        path,
        method: 'GET',
        headers: buildAuthHeaders(credentials, ticket),
        rejectUnauthorized: credentials.verify_ssl,
      },
      '',
      deadlineAt,
    ).catch((error: unknown) => {
      throw requestFailure('Proxmox API request failed', error, secretsOf(credentials, ticket));
    });

  // Token auth needs no ticket at all — the credential authenticates every request by itself.
  const usesTicket = credentials.authMode === 'ticket';
  const reused = usesTicket ? cachedTicket(login) : null;
  let ticket = usesTicket ? (reused ?? (await logIn(login, deadlineAt))) : null;
  let reply = await get(ticket);
  if (reply.statusCode === 401 && reused) {
    // A reused ticket can have been revoked since. A fresh one that is refused will not get better.
    // Another call may have logged in again meanwhile, and its ticket is the one to try.
    dropTicket(login, reused);
    ticket = cachedTicket(login) ?? (await logIn(login, deadlineAt));
    reply = await get(ticket);
  }
  if (reply.statusCode === 401 && ticket) {
    dropTicket(login, ticket);
  }

  const secrets = secretsOf(credentials, ticket);

  // STATUS FIRST. A failed request must never be resolved as data, whatever the body parses to —
  // see describeHttpFailure.
  const statusCode = reply.statusCode ?? 0;
  if (statusCode < 200 || statusCode >= 300) {
    throw describeHttpFailure(path, statusCode, redactForError(reply.body, secrets), credentials.authMode);
  }

  let payload: ProxmoxApiEnvelope<T>;
  try {
    payload = JSON.parse(reply.body) as ProxmoxApiEnvelope<T>;
  } catch {
    const safeBody = redactForError(reply.body, secrets);
    throw describeNonJsonResponse('Proxmox API', path, reply.statusCode, safeBody, parseErrorFor(safeBody));
  }
  if (typeof payload !== 'object' || payload === null || !('data' in payload || 'errors' in payload)) {
    const quoted = redactForError(reply.body, secrets).slice(0, 200);
    throw new Error(`Proxmox API ${path} answered with JSON that is not a Proxmox answer: ${quoted}`);
  }
  const errors = payload.errors;
  if (errors && (typeof errors !== 'object' || Object.keys(errors).length > 0)) {
    const text = Array.isArray(errors)
      ? errors.join(', ')
      : typeof errors === 'string'
        ? errors
        : JSON.stringify(errors);
    throw new Error(`Proxmox API error: ${redactForError(text, secrets).slice(0, 1000)}`);
  }
  return redactInData((payload.data ?? null) as T, secrets);
}
