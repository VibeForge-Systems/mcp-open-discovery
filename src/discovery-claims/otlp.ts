import { readBoundedBody } from '../utils/bounded-body';
import { CLAIM_BOUNDS, type AliasKey, type DiscoveryClaim, type DiscoveryClaimBatch } from './claims';

/**
 * OTLP/HTTP+JSON ENCODING FOR A DISCOVERY-CLAIM BATCH.
 *
 * WHY THIS IS HAND-ROLLED RATHER THAN THE OTEL SDK, in order of weight:
 *
 *   1. IT IS THE ONLY WAY TO GET THE RESOURCE SPLIT THE DESIGN REQUIRES. A claim's identifying keys
 *      belong at RESOURCE level, and one probe asserts claims about many entities. In the OTel JS
 *      Logs SDK `resource` is a LoggerProvider constructor option and the emit call takes no
 *      resource, so one provider describes one producer — it cannot express per-entity resources at
 *      all, short of one provider per discovered host.
 *   2. ZERO NEW DEPENDENCIES. Global fetch, which is not a module and therefore cannot enter the
 *      sandbox child's measured package graph, and which is already this repo's egress client.
 *      The logs SDK and all three of its OTLP exporters are experimental packages besides.
 *   3. IT KEEPS FD 1 CLEAN. The stdio transport owns stdout, proven by injection in the merge bar.
 *      The OTel SDK's diagnostic logger and console exporters write there.
 *
 * WHAT HAND-ROLLING COSTS, AND IT IS NOT SMALL: the protobuf-JSON mapping is strict and drift is
 * SILENT AT THE RECEIVER. An OTLP/JSON receiver must ignore fields it does not recognise, so a
 * single misspelling — resourceLogs as resource_logs — decodes to an EMPTY request, and a
 * conforming collector answers 200 with partial_success unset, which is byte-identical to total
 * success. That is why this module is checked against a schema transcribed from the upstream proto
 * with no additional properties allowed, rather than against a stub written by its own author.
 */

/** The OTel severity number for INFO. A discovery finding is informational, not a problem report. */
const SEVERITY_NUMBER_INFO = 9;

/**
 * The event name every discovery claim carries.
 *
 * EMITTED TWICE, DELIBERATELY. The top-level eventName field is what makes a log record an Event
 * under the pinned conventions, and the event.name ATTRIBUTE is the older spelling that receivers
 * predating the dedicated field still key on. The two rules in play pull opposite ways — the newer
 * conventions deprecate the attribute, while unknown fields are silently ignored by older
 * receivers — so carrying both is the only encoding that is understood by both generations. The
 * conformance suite asserts both are present so this cannot be tidied away by someone who has read
 * only one half of the spec.
 */
const CLAIM_EVENT_NAME = 'openesm.claim.asserted';

export interface OtlpEncodeOptions {
  /** Pinned semantic-convention version, emitted as schemaUrl on both ResourceLogs and ScopeLogs. */
  semconvVersion: string;
  /** This server's identity. Carried alongside the subject keys; see the note in encodeClaimBatch. */
  serviceName: string;
  serviceVersion: string;
  serviceInstanceId: string;
  /** Stamped by the host, never by an extractor: a contained plugin cannot see the request context. */
  actionId?: string | null;
  correlationId?: string | null;
}

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: AnyValue[] } }
  | { kvlistValue: { values: KeyValue[] } };

interface KeyValue {
  key: string;
  value: AnyValue;
}

/**
 * One JSON value as an OTLP AnyValue.
 *
 * int64 fields are DECIMAL STRINGS in proto3 JSON, which is the trap that makes a hand-rolled
 * encoder fail silently: a number where a string is required is dropped by the receiver with no
 * error. Integers therefore go out as intValue strings and only non-integers use doubleValue.
 */
function toAnyValue(value: unknown, depth = 0): AnyValue | null {
  if (depth > 8) {
    return { stringValue: '[depth bound]' };
  }
  if (value === null || value === undefined) {
    // An attribute with no value is OMITTED rather than sent as an empty string. Absence must stay
    // absence: a receiver cannot distinguish an empty string we invented from one the device
    // actually reported, and manufacturing one is the invariant this project enforces elsewhere by
    // returning undefined rather than a guessed status.
    return null;
  }
  if (typeof value === 'string') {
    return { stringValue: value.slice(0, CLAIM_BOUNDS.maxAttributeValueLength) };
  }
  if (typeof value === 'boolean') {
    return { boolValue: value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { stringValue: String(value) };
    }
    return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'bigint') {
    return { intValue: value.toString() };
  }
  if (Array.isArray(value)) {
    const values: AnyValue[] = [];
    for (const entry of value) {
      const encoded = toAnyValue(entry, depth + 1);
      if (encoded) {
        values.push(encoded);
      }
    }
    return { arrayValue: { values } };
  }
  if (typeof value === 'object') {
    const values: KeyValue[] = [];
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const encoded = toAnyValue(entry, depth + 1);
      if (encoded) {
        values.push({ key, value: encoded });
      }
    }
    return { kvlistValue: { values } };
  }
  return { stringValue: String(value) };
}

function attribute(key: string, value: unknown): KeyValue | null {
  const encoded = toAnyValue(value);
  return encoded ? { key, value: encoded } : null;
}

function attributes(entries: Array<KeyValue | null>): KeyValue[] {
  return entries.filter((entry): entry is KeyValue => entry !== null).slice(0, CLAIM_BOUNDS.maxAttributesPerClaim);
}

/**
 * The identity of a group of claims, as asserted.
 *
 * NOT an entity identity. Two claims whose subject key-sets differ stay in DIFFERENT groups even
 * when a human would say they describe one host, because deciding that two key-sets denote one
 * entity is identity resolution and this server is specified never to perform it. So the unit here
 * is the distinct subject key-set a tool asserted, and the downstream resolver — which is allowed
 * to merge — does the rest. Reading the design rule as group-by-entity-we-infer would make this
 * module the very component the architecture forbids.
 */
function subjectFingerprint(subject: AliasKey[]): string {
  return subject
    .map((key) => `${key.name}\u0000${key.value}\u0000${key.scope ?? ''}`)
    .sort()
    .join('\u0001');
}

/**
 * Alias keys as resource attributes.
 *
 * A scoped key emits a companion <name>.scope attribute rather than being mangled into the name,
 * so the registry's semantic-convention spellings stay exactly what the conventions define
 * (host.name is host.name, not host.name@subnet) while the scope that makes the value unique
 * travels with it and remains joinable.
 */
function appendUnique(into: Map<string, string[]>, name: string, value: string): void {
  const seen = into.get(name);
  if (!seen) {
    into.set(name, [value]);
    return;
  }
  if (!seen.includes(value)) {
    seen.push(value);
  }
}

function pushGrouped(entries: Array<KeyValue | null>, name: string, list: string[]): void {
  const [first, ...others] = list;
  if (first === undefined) {
    return;
  }
  entries.push(attribute(name, others.length === 0 ? first : list));
}

function subjectAttributes(subject: AliasKey[]): KeyValue[] {
  // GROUPED BY NAME, because an OTLP attribute collection is a MAP. Two entries sharing a key are
  // not two values; they are a malformed collection, and nothing rejects it — the JSON is
  // structurally valid, so the schema conformance check passes and a receiver is free to keep
  // either entry and drop the other. The loss would be silent at every layer.
  //
  // This is reachable, not theoretical: host.mac is multi-valued by definition in the registry,
  // and a switch or a bridge has one address per interface, so the first extractor that reads an
  // interface table emits a subject with repeated names. aliasKeys() de-duplicates on name plus
  // scope plus VALUE and therefore keeps both addresses, exactly as it should — which is what
  // delivers two same-named keys here.
  //
  // One name therefore emits one attribute, carrying an array when the subject asserted more than
  // one value for it. That is also what the registry asks for: host.mac is typed string[].
  const values = new Map<string, string[]>();
  const scopes = new Map<string, string[]>();
  for (const key of subject) {
    appendUnique(values, key.name, key.value);
    if (typeof key.scope === 'string' && key.scope.length > 0) {
      appendUnique(scopes, key.name, key.scope);
    }
  }
  const entries: Array<KeyValue | null> = [];
  for (const [name, list] of values) {
    pushGrouped(entries, name, list);
    const scopeList = scopes.get(name);
    if (scopeList) {
      pushGrouped(entries, `${name}.scope`, scopeList);
    }
  }
  return attributes(entries);
}

function toUnixNanoString(isoTimestamp: string): string {
  const millis = Date.parse(isoTimestamp);
  if (!Number.isFinite(millis)) {
    return '0';
  }
  // Built as a string rather than via Number: 2026 in nanoseconds exceeds Number.MAX_SAFE_INTEGER,
  // so computing it numerically loses the low digits before it is ever serialised.
  return `${BigInt(millis) * 1000000n}`;
}

function logRecordFor(claim: DiscoveryClaim, options: OtlpEncodeOptions): Record<string, unknown> {
  const timestamp = toUnixNanoString(claim.asserted_at);
  return {
    timeUnixNano: timestamp,
    observedTimeUnixNano: timestamp,
    severityNumber: SEVERITY_NUMBER_INFO,
    severityText: 'INFO',
    eventName: CLAIM_EVENT_NAME,
    body: {
      kvlistValue: { values: attributes([attribute('predicate', claim.predicate), attribute('value', claim.value)]) },
    },
    attributes: attributes([
      attribute('event.name', CLAIM_EVENT_NAME),
      attribute('claim.id', claim.claim_id),
      attribute('claim.type', claim.type),
      attribute('claim.predicate', claim.predicate),
      attribute('claim.asserter', claim.asserter),
      attribute('claim.asserter_class', claim.asserter_class),
      attribute('claim.asserted_at', claim.asserted_at),
      attribute('claim.valid_from', claim.valid_from),
      attribute('claim.confidence', claim.confidence),
      attribute('claim.evidence_ref', claim.evidence_ref),
      attribute('claim.status', claim.status),
      // Only on a claim whose source the caller chose, so a consumer tells the two apart by presence.
      claim.source ? attribute('claim.source.origin', claim.source.origin) : null,
      claim.source ? attribute('claim.source.configured', claim.source.configured) : null,
      options.actionId ? attribute('claim.action_id', options.actionId) : null,
      options.correlationId ? attribute('claim.correlation_id', options.correlationId) : null,
    ]),
  };
}

/**
 * A batch as an OTLP ExportLogsServiceRequest body.
 *
 * One ResourceLogs per distinct subject key-set, and within it ONE LOGRECORD PER CLAIM.
 *
 * THAT IS A DEVIATION FROM THE SPEC, RECORDED HERE RATHER THAN IMPLIED. The requirement is one log
 * record per entity per claim batch; the design note refines it to one per entity and claim class,
 * chunked under the attribute cap. This emits one per claim, which for a device with hundreds of
 * interfaces is two orders of magnitude more records than either reading asks for. The grouping by
 * claim type below is real but affects ORDER ONLY — the inner loop still pushes one record per
 * claim — so an earlier version of this comment described a record-count behaviour that does not
 * exist. Collapsing it is a wire-shape decision (does one record carry its claims as a predicate
 * map, or as an array of per-claim entries with the shared fields lifted to record level?) and so
 * it is a change of its own, with a records-per-entity assertion to pin whichever shape wins. The
 * suite currently pins only the ResourceLogs count, which is why this read as conforming.
 *
 * There is no tenant field anywhere in this payload by design — tenancy is carried by the exporter
 * credential, so a claim cannot assert which tenant it belongs to and cannot be replayed into the
 * wrong one.
 */
export function encodeClaimBatch(batch: DiscoveryClaimBatch, options: OtlpEncodeOptions): Record<string, unknown> {
  const groups = new Map<string, { subject: AliasKey[]; byType: Map<string, DiscoveryClaim[]> }>();
  for (const claim of batch.claims) {
    const fingerprint = subjectFingerprint(claim.subject);
    let group = groups.get(fingerprint);
    if (!group) {
      group = { subject: claim.subject, byType: new Map() };
      groups.set(fingerprint, group);
    }
    const bucket = group.byType.get(claim.type);
    if (bucket) {
      bucket.push(claim);
    } else {
      group.byType.set(claim.type, [claim]);
    }
  }

  const schemaUrl = `https://opentelemetry.io/schemas/${options.semconvVersion}`;
  const resourceLogs: Array<Record<string, unknown>> = [];

  for (const group of groups.values()) {
    const logRecords: Array<Record<string, unknown>> = [];
    for (const claims of group.byType.values()) {
      for (const claim of claims) {
        logRecords.push(logRecordFor(claim, options));
      }
    }
    resourceLogs.push({
      resource: {
        attributes: [
          ...subjectAttributes(group.subject),
          // THE PRODUCER'S IDENTITY RIDES ALONGSIDE THE SUBJECT'S, and this is a documented
          // deviation rather than an oversight: the pinned conventions make service.name required
          // at resource level and expect the resource to describe the PRODUCER, while this encoder
          // uses it to describe the SUBJECT of the claims. Omitting service.name would make every
          // ResourceLogs violate the schema it declares and would bucket discovery events under an
          // unknown service in any backend that keys on it.
          ...attributes([
            attribute('service.name', options.serviceName),
            attribute('service.version', options.serviceVersion),
            attribute('service.instance.id', options.serviceInstanceId),
          ]),
        ],
      },
      schemaUrl,
      scopeLogs: [
        {
          scope: { name: options.serviceName, version: options.serviceVersion },
          schemaUrl,
          logRecords,
        },
      ],
    });
  }

  return { resourceLogs };
}

/**
 * The logs endpoint for a configured base or per-signal URL.
 *
 * Two names exist in the OTLP exporter configuration and they mean different things: a per-signal
 * logs endpoint is used VERBATIM, while a base endpoint has the signal path appended. Concatenating
 * a path onto whichever one happens to be set breaks the standard operator configuration, which
 * matters because the whole promise of this feature is that it can be pointed at any collector.
 */
/**
 * The endpoint with any credentials removed, for anything a caller or a log will see.
 *
 * A collector URL is operator-supplied and may legitimately carry basic-auth userinfo —
 * https://user:token@collector.internal/ — and this server echoes the endpoint back on both the
 * success report and the failure message. Echoing it verbatim would put that token in the tool
 * result, in the transcript of whatever client called it, and in any log that captured the error.
 * The repo already guards this shape elsewhere: the Zabbix extractor builds its instance scope
 * from the hostname specifically so it cannot carry userinfo.
 *
 * The REQUEST still uses the real endpoint. This is display only.
 *
 * An unparseable value is redacted by shape rather than returned, because the one thing worse than
 * an ugly diagnostic is a credential printed by the error path of a URL too malformed to parse.
 */
export function redactEndpointForDisplay(endpoint: string): string {
  try {
    const url = new URL(endpoint);
    if (!url.username && !url.password) {
      return endpoint;
    }
    url.username = '***';
    url.password = '';
    return url.toString();
  } catch {
    return scrubCredentials(endpoint);
  }
}

/**
 * Remove any URL userinfo from arbitrary text, for anything that might carry an endpoint.
 *
 * Redacting the endpoint FIELD was not enough, which is the finding this exists for. Node refuses
 * to construct a request from a URL carrying credentials and the TypeError it throws quotes the
 * whole URL back:
 *
 *   Request cannot be constructed from a URL that includes credentials: http://u:s3cr3t@host/v1/logs
 *
 * That message becomes the failure outcome, which is returned to the caller and logged. So any
 * message leaving this module is scrubbed, globally rather than once, and the pattern is anchored
 * on the scheme separator so an ordinary at-sign in prose is left alone.
 */
export function scrubCredentials(text: string): string {
  return text.replace(/\/\/[^\s/@]*@/g, '//***@');
}

/**
 * The same, and every configured header value as well.
 *
 * A collector writes its own error text and can quote the request back, header included. The part
 * after a scheme word is hidden on its own too, because `Bearer abc` may come back as `abc`.
 */
export function scrubSecrets(text: string, headers: Readonly<Record<string, string>> = {}): string {
  const secrets = Object.values(headers)
    .flatMap((value) => [value, ...value.split(/\s+/).slice(1)])
    .filter((value) => value.length > 0)
    // Longest first, so a value is not left half hidden by a shorter one inside it.
    .sort((left, right) => right.length - left.length);
  return secrets.reduce((shown, secret) => shown.split(secret).join('***'), scrubCredentials(text));
}

/**
 * Userinfo in the configured endpoint, refused BEFORE a request is attempted.
 *
 * Failing early is the honest behaviour for a value that cannot work anyway: Node will not build a
 * request from it, so the only thing letting it through buys is a leaky TypeError. The refusal
 * names the variable and never echoes the value.
 */
export function endpointCarriesCredentials(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return Boolean(url.username || url.password);
  } catch {
    return /\/\/[^\s/@]*@/.test(endpoint);
  }
}

export function resolveLogsEndpoint(input: { endpoint?: string | null; logsEndpoint?: string | null }): string | null {
  if (typeof input.logsEndpoint === 'string' && input.logsEndpoint.length > 0) {
    return input.logsEndpoint;
  }
  if (typeof input.endpoint !== 'string' || input.endpoint.length === 0) {
    return null;
  }
  try {
    const base = new URL(input.endpoint.endsWith('/') ? input.endpoint : `${input.endpoint}/`);
    return new URL('v1/logs', base).href;
  } catch {
    return null;
  }
}

export type ExportOutcome =
  | { kind: 'success'; recordCount: number }
  | { kind: 'accepted-with-warning'; recordCount: number; message: string }
  | { kind: 'partial'; recordCount: number; rejected: number; message: string }
  /** The status accepts the batch. The answer was too long or broke off, so whether it rejects records is unknown. */
  | { kind: 'accepted-details-unread'; recordCount: number; message: string }
  | { kind: 'failed'; status: number | null; message: string };

/**
 * An export response decoded into an outcome.
 *
 * THREE CASES, AND TWO OF THEM LOOK ALIKE TO A NAIVE CHECK. rejected_log_records is an int64, so
 * proto3 JSON sends it as a DECIMAL STRING — a truthiness test on it treats the string zero as
 * success and a numeric comparison against it never matches. And the specification allows a FULLY
 * accepted request to carry a populated partial_success whose rejected count is zero, purely as a
 * warning channel, so the presence of the field is not itself a failure signal.
 *
 * A populated partial_success is also explicitly NOT retryable: the records were rejected for what
 * they are, so sending them again produces the same result. Nothing here retries.
 */
export function decodeExportResponse(
  status: number,
  body: unknown,
  recordCount: number,
  headers: Readonly<Record<string, string>> = {},
): ExportOutcome {
  if (status >= 300 && status < 400) {
    return {
      kind: 'failed',
      status,
      message: `collector answered with a redirect (HTTP ${status}), which is not followed; set the endpoint to the final address`,
    };
  }
  if (status < 200 || status >= 300) {
    return { kind: 'failed', status, message: `collector returned HTTP ${status}` };
  }
  const partial = body && typeof body === 'object' ? (body as { partialSuccess?: unknown }).partialSuccess : undefined;
  if (!partial || typeof partial !== 'object') {
    return { kind: 'success', recordCount };
  }
  const detail = partial as { rejectedLogRecords?: unknown; errorMessage?: unknown };
  const rejected = Number(detail.rejectedLogRecords ?? 0);
  // Scrubbed too: this string comes from the collector, so it is remote input being placed into
  // this server's own tool output, and it is free to quote back whatever it likes.
  const message = typeof detail.errorMessage === 'string' ? scrubSecrets(detail.errorMessage, headers) : '';
  if (Number.isFinite(rejected) && rejected > 0) {
    return { kind: 'partial', recordCount, rejected, message };
  }
  if (message.length > 0) {
    return { kind: 'accepted-with-warning', recordCount, message };
  }
  return { kind: 'success', recordCount };
}

/** The most of a collector's answer that is read. It carries a count and a message, if anything. */
const MAX_ANSWER_BYTES = 64 * 1024;

export interface ExportRequest {
  endpoint: string;
  payload: Record<string, unknown>;
  recordCount: number;
  timeoutMs: number;
  headers?: Readonly<Record<string, string>>;
  /** The caller's cancellation signal, so a client abandoning the call abandons the POST with it. */
  signal?: AbortSignal;
}

/**
 * One export, awaited.
 *
 * AWAITED RATHER THAN BUFFERED, which is what removes a whole class of failure: with no background
 * batch there is nothing to flush at shutdown, so this needs no stage inside the shutdown sequence,
 * no share of a budget that is already fully allocated, and it cannot lose data to the
 * unconditional process exit. The residual case is narrower and is stated rather than hidden — a
 * POST still in flight when a termination signal arrives dies with the process and reports nothing.
 *
 * The timeout is explicit because the default for fetch is none at all: against a black-holed
 * collector an un-timed request never settles, the promised report reaches nobody, and the socket
 * leaks for the life of the process.
 */
export async function exportClaimBatch(request: ExportRequest): Promise<ExportOutcome> {
  const timeoutSignal = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;
  const headers = request.headers ?? {};
  try {
    const response = await fetch(request.endpoint, {
      method: 'POST',
      // Set explicitly rather than inferred from the body: a pre-serialised payload would otherwise
      // go out with no content type at all, and the receiver would refuse it.
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(request.payload),
      signal,
      // The batch describes the operator's network and carries their credential, so it goes to the
      // host they named and no other. A redirect comes back as its own status and is a failure.
      redirect: 'manual',
    });
    let answer: Buffer | null = null;
    let unread = `is longer than ${MAX_ANSWER_BYTES} bytes and was not read`;
    try {
      answer = await readBoundedBody(response, MAX_ANSWER_BYTES);
    } catch {
      unread = 'broke off and was not read to its end';
    }
    if (!answer && response.ok) {
      return {
        kind: 'accepted-details-unread',
        recordCount: request.recordCount,
        message: `the answer ${unread}, so claims it rejects are not counted`,
      };
    }
    let body: unknown = null;
    try {
      body = answer && JSON.parse(new TextDecoder().decode(answer));
    } catch {
      // A success with an unparseable or empty body is still a success: the specification lets a
      // server answer an accepted request with an empty response.
      body = null;
    }
    return decodeExportResponse(response.status, body, request.recordCount, headers);
  } catch (error) {
    const message = scrubSecrets(error instanceof Error ? error.message : 'export failed', headers);
    return { kind: 'failed', status: null, message };
  }
}
