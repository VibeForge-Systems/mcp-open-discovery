// One HTTP exchange, bounded in time and size. Vendored by every plugin that calls an HTTP API with
// the global fetch; edit plugins/scripts/bounded-fetch-canonical.ts and run sync-shared.js.

export interface BoundedFetchOptions {
  /** For the whole exchange, the body included. */
  deadlineMs: number;
  /** When the deadline started, for a call that makes several requests. Now, when left out. */
  startedAt?: number;
  /** The most bytes of body accepted, counted after decompression. */
  maxBytes: number;
  /** The caller's own cancellation. */
  signal?: AbortSignal | undefined;
}

export interface BoundedReply {
  status: number;
  ok: boolean;
  headers: Headers;
  body: Buffer;
  text(): string;
}

/** What went wrong, with the reason that fetch keeps in `cause`: its own message is only "fetch failed". */
function describeFetchError(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const cause = error.cause;
  const detail = cause instanceof Error ? cause.message || (cause as NodeJS.ErrnoException).code : undefined;
  return detail && detail !== error.message ? `${error.message} (${detail})` : error.message;
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`the answer is larger than ${maxBytes / (1024 * 1024)} MiB`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** `text` without the slashes at its end. A pattern such as one that matches slashes up to the end takes quadratic time on many slashes. */
export function trimTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === '/') {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Sends one request and reads its whole answer. A redirect is returned like any other answer and never
 * followed, so what the request carries goes only to the address it was made for.
 */
export async function boundedFetch(
  url: string,
  init: RequestInit,
  options: BoundedFetchOptions,
): Promise<BoundedReply> {
  const remaining = (options.startedAt ?? Date.now()) + options.deadlineMs - Date.now();
  const deadline = AbortSignal.timeout(Math.max(0, remaining));
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  try {
    const response = await fetch(url, { ...init, redirect: 'manual', signal });
    const body = await readBody(response, options.maxBytes);
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      body,
      text: () => new TextDecoder().decode(body),
    };
  } catch (error) {
    if (options.signal?.aborted) {
      throw new Error('the call was cancelled', { cause: error });
    }
    if (deadline.aborted) {
      throw new Error(`no complete answer within ${options.deadlineMs / 1000} seconds`, { cause: error });
    }
    throw new Error(describeFetchError(error), { cause: error });
  }
}
