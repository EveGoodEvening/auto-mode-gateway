import { bounded } from './decisions.js';
import { ChatResponseError, ResponsesResponseError } from './errors.js';
import { JsonRetentionScanner, type JsonRetention, type JsonRetentionProtocol } from './json-retention.js';
import { COMPLETION_TIMEOUT_MS, IDLE_TIMEOUT_MS } from './limits.js';
import type { ResponseReservation } from './response-budget.js';
import type { ResponseScope } from './response-scope.js';

export interface StoredBytes {
  bytes: Uint8Array;
  lease: ResponseReservation;
}

/** Keep a dense prefix charged as reasoning. A later key can change the classification
 * in either direction, so adjust just the difference, even for one-byte chunks. */
class JsonChunks {
  private readonly chunks: StoredBytes[] = [];
  private total = 0;
  private charged = 0;
  private cursor = 0;

  constructor(
    private readonly protocol: JsonRetentionProtocol,
    private readonly scope: ResponseScope,
    private readonly metadata: ResponseReservation,
  ) {}

  append(bytes: Uint8Array, scanner: JsonRetentionScanner): void {
    const lease = this.scope.adoptChunk(bytes);
    if (!bytes.byteLength && this.protocol !== 'chat') return this.scope.release(lease);
    try {
      this.metadata.resize(this.metadata.bytes + (this.protocol === 'anthropic' ? 128 : 32));
    } catch (error) { this.scope.release(lease); throw error; }
    this.chunks.push({ bytes, lease });
    this.total += bytes.byteLength;
    if (this.protocol === 'chat' && lease.reasoning) lease.resize(lease.bytes, 0);
    scanner.feed(bytes);
    const status = scanner.snapshot();
    // A shadow copy can arrive with a provisional reasoning charge. Reclassify
    // it before advancing the prefix, with no intervening allocation or await.
    if (lease.reasoning) lease.resize(lease.bytes, 0);
    this.classify(status);
  }

  private classify(status: JsonRetention): void {
    const target = status.ambiguous ? this.total : status.reasoningBytes + status.pendingBytes;
    while (this.charged < target) {
      const { lease } = this.chunks[this.cursor]!;
      const amount = Math.min(lease.bytes - lease.reasoning, target - this.charged);
      lease.resize(lease.bytes, lease.reasoning + amount);
      this.charged += amount;
      if (lease.reasoning === lease.bytes) this.cursor++;
    }
    while (this.charged > target) {
      if (!this.chunks[this.cursor]?.lease.reasoning) this.cursor--;
      const { lease } = this.chunks[this.cursor]!;
      const amount = Math.min(lease.reasoning, this.charged - target);
      lease.resize(lease.bytes, lease.reasoning - amount);
      this.charged -= amount;
    }
  }

  finish(status: JsonRetention): StoredBytes {
    if (!status.complete || status.ambiguous) {
      if (this.protocol === 'responses') throw new ResponsesResponseError('Invalid Responses JSON');
      if (this.protocol === 'chat') throw new ChatResponseError('Invalid Chat JSON');
      // Messages uses an explicit UTF-8/JSON parse error and diagnostic contract.
    }
    this.classify(status);
    if (this.chunks.length === 1 && this.protocol !== 'chat') return this.chunks.pop()!;
    const lease = this.scope.reserve(this.total, this.charged);
    try {
      const bytes = new Uint8Array(this.total);
      let offset = 0;
      for (const chunk of this.chunks) {
        bytes.set(chunk.bytes, offset);
        offset += chunk.bytes.byteLength;
      }
      return { bytes, lease };
    } catch (error) { this.scope.release(lease); throw error; }
  }

  clear(): void {
    while (this.chunks.length) this.scope.release(this.chunks.pop()!.lease);
    if (this.protocol === 'responses') this.scope.release(this.metadata);
    else if (this.protocol === 'anthropic') this.metadata.resize(0);
  }
}

/** Collect the original bytes once. Bound pending reasoning before consolidation or decoding. */
export async function collectJson(
  source: ReadableStream<Uint8Array>, protocol: JsonRetentionProtocol, signal: AbortSignal,
  scope: ResponseScope,
): Promise<StoredBytes> {
  const { budget } = scope;
  const reader = source.getReader();
  let chunks: JsonChunks | undefined;
  const deadline = Date.now() + COMPLETION_TIMEOUT_MS;
  let lastByte = Date.now();
  let scanner: JsonRetentionScanner | undefined;
  try {
    chunks = new JsonChunks(protocol, scope, scope.reserve(0));
    scanner = new JsonRetentionScanner(protocol, 'response', budget);
    while (true) {
      const remaining = Math.min(deadline - Date.now(), IDLE_TIMEOUT_MS - (Date.now() - lastByte));
      const item = await bounded(reader.read(), remaining, signal);
      if (protocol !== 'anthropic' && (Date.now() >= deadline || Date.now() - lastByte >= IDLE_TIMEOUT_MS)) {
        if (!item.done) budget.releaseBytes(item.value);
        if (protocol === 'responses') throw new ResponsesResponseError('Response collection deadline exceeded');
        if (protocol === 'chat') throw new ChatResponseError('Chat collection deadline exceeded');
      }
      if (item.done) break;
      if (item.value.byteLength) lastByte = Date.now();
      chunks.append(item.value, scanner);
    }
    return chunks.finish(scanner.finish());
  } catch (error) {
    void reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    scanner?.finish();
    chunks?.clear();
    reader.releaseLock();
  }
}
