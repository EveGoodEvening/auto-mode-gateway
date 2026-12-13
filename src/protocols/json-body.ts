import { collectJson, type StoredBytes } from './collect-json.js';
import type { JsonRetentionProtocol } from './json-retention.js';
import { parsedJsonBound } from './json-size.js';
import type { ResponseAccounting } from './response-budget.js';
import { ResponseScope } from './response-scope.js';

/** Own raw and parsed JSON until the protocol either copies the result or transfers its bytes. */
export class JsonBody extends ResponseScope {
  private original?: StoredBytes;
  private transferred = false;

  static async transform(
    source: ReadableStream<Uint8Array>, protocol: JsonRetentionProtocol, signal: AbortSignal,
    accounting: ResponseAccounting | undefined, process: (body: JsonBody) => Promise<Response>,
  ): Promise<Response> {
    const body = new JsonBody(accounting);
    try {
      body.original = await collectJson(source, protocol, signal, body);
      return await process(body);
    } finally {
      body.dropRaw();
      body.releaseRetained();
      if (!body.transferred) body.closeBudget();
    }
  }

  get bytes(): Uint8Array { return this.original!.bytes; }
  get reasoning(): number { return this.original!.lease.reasoning; }

  dropRaw(): void {
    const lease = this.original?.lease;
    this.original = undefined;
    this.release(lease);
  }

  /** For the OpenAI formats, the parsed reasoning bound is protocol-specific. */
  parse(reasoningBound: (source: string, rawReasoning: number) => number): unknown {
    const decoded = this.reserve(this.bytes.byteLength * 2, this.reasoning * 2);
    try {
      const source = new TextDecoder('utf-8', { fatal: true }).decode(this.bytes);
      const size = parsedJsonBound(source);
      this.reserve(size, Math.min(size, reasoningBound(source, this.reasoning)));
      return JSON.parse(source);
    } finally { this.release(decoded); }
  }

  /** Messages needs a separate final pull to confirm native delivery. Responses closes on enqueue. */
  deliver(response: Response, replacement?: StoredBytes, onDelivered?: () => void): Response {
    const { bytes, lease } = replacement ?? this.original!;
    const headers = new Headers(response.headers);
    if (replacement) headers.delete('content-length');
    this.budget.registerBytes(bytes, lease);
    let pending: Uint8Array | undefined = bytes;
    const cleanup = () => {
      pending = undefined;
      lease.release();
      this.closeBudget();
    };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pending) {
          const chunk = pending;
          pending = undefined;
          controller.enqueue(chunk);
          lease.release();
          if (onDelivered) return;
        }
        cleanup();
        onDelivered?.();
        controller.close();
      },
      cancel: cleanup,
    }, { highWaterMark: onDelivered ? 0 : 1 });
    const result = new Response(stream, { status: response.status, statusText: response.statusText, headers });
    if (!replacement) this.original = undefined;
    this.transfer(lease);
    this.transferred = true;
    return result;
  }
}
