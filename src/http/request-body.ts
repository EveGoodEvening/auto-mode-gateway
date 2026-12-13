export class BodyTooLarge extends Error {}

// Consume incrementally with a strict bound, before contacting the upstream.
// This also rejects chunked bodies without trusting Content-Length, and leaves
// opaque/non-JSON bytes untouched. Payload size and its final copy are bounded.
export async function boundedBody(
  request: Request, limit: number, lengthPolicy: 'ignore-invalid' | 'reject-invalid' = 'ignore-invalid',
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (/^\d+$/.test(declared) ? Number(declared) > limit : lengthPolicy === 'reject-invalid')) {
    await request.body?.cancel().catch(() => {});
    throw new BodyTooLarge();
  }
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > limit - size) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLarge();
      }
      size += value.byteLength;
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
