import https from 'node:https';

/** How long one tool call may take on the network, the login included. */
export const CALL_DEADLINE_MS = 30_000;

/** The largest answer read. A cluster of ten thousand guests answers with a few megabytes. */
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface HttpReply {
  statusCode: number | undefined;
  body: string;
}

/**
 * One HTTPS request, bounded in time and in size. It follows no redirect: a 3xx answer is returned
 * like any other, so no credential goes anywhere but to the host it was sent to.
 *
 * `deadlineAt` is shared by every request of one tool call, and it covers the whole exchange. A
 * socket timeout alone would not: a host that sends one byte now and then never triggers it.
 */
export function sendRequest(options: https.RequestOptions, payload: string, deadlineAt: number): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      outcome();
    };
    const fail = (error: Error): void => finish(() => reject(error));

    // Throws, rather than emitting an error, for a header or a host it cannot send. That rejects the
    // promise, and nothing is armed yet.
    const request = https.request(options, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        if (settled) {
          return;
        }
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          fail(new Error(`the answer is larger than ${MAX_RESPONSE_BYTES / (1024 * 1024)} MiB`));
          request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        finish(() => resolve({ statusCode: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      response.on('error', (error: Error) => {
        fail(new Error(`the connection closed before the answer was complete (${error.message})`));
      });
    });
    const timer = setTimeout(
      () => {
        fail(new Error(`no complete answer within ${CALL_DEADLINE_MS / 1000} seconds`));
        request.destroy();
      },
      Math.max(0, deadlineAt - Date.now()),
    );
    request.on('error', fail);
    if (payload) {
      request.write(payload);
    }
    request.end();
  });
}
