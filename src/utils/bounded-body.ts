/**
 * The body of a fetch answer, or null when it is longer than `maxBytes`, counted after decompression.
 *
 * Reading stops at the limit. Cancelling the stream closes the connection, so the rest is not received.
 */
export async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer | null> {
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
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
