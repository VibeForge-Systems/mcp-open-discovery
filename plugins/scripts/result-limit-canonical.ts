// CANONICAL limit on the size of one tool result. This file is the single source of truth; the
// per-plugin plugins/src/<name>/src/result-limit.ts copies are generated from it by
// plugins/scripts/sync-shared.js. Do NOT edit a copy directly: edit this file and run
// `node plugins/scripts/sync-shared.js`. Only plugins that hold a src/result-limit.ts vendor it.
//
// What a program or a device answers is capped where it is read (command.ts). A result can still be
// several times that size, because JSON escapes text and the json format carries the data twice. So the
// finished response is measured, as it goes over the wire.

const DEFAULT_MAX_RESULT_BYTES = 4 * 1024 * 1024;
const LOWEST = 64 * 1024;
const HIGHEST = 64 * 1024 * 1024;

export function maxResultBytes(): number {
  const raw = process.env.MCP_OD_MAX_RESULT_BYTES?.trim();
  if (!raw) {
    return DEFAULT_MAX_RESULT_BYTES;
  }
  const value = /^\d{1,9}$/.test(raw) ? Number(raw) : 0;
  if (value < LOWEST || value > HIGHEST) {
    throw new Error(`MCP_OD_MAX_RESULT_BYTES must be a whole number from ${LOWEST} to ${HIGHEST}`);
  }
  return value;
}

/**
 * The response with as much in it as the limit allows. `build` makes one from the first `count` rows,
 * or characters, of `length`, and says so in the response when that is not all of them.
 */
export function fitResponse<T extends object>(length: number, build: (count: number) => T): T {
  const limit = maxResultBytes();
  let count = length;
  let response = build(count);
  for (let size = sizeOf(response); size > limit; size = sizeOf(response)) {
    if (count === 0) {
      throw new Error(`The result is larger than the ${limit} bytes that MCP_OD_MAX_RESULT_BYTES allows`);
    }
    // At least a twentieth less each time, so this ends after a few rounds however uneven the rows are.
    count = Math.floor(count * 0.95 * (limit / size));
    response = build(count);
  }
  return response;
}

function sizeOf(response: object): number {
  return Buffer.byteLength(JSON.stringify(response));
}
