import { createParser, type EventSourceMessage } from 'eventsource-parser';
import { MAX_REASONING_BYTES, MAX_RESPONSE_BYTES } from './limits.js';
import { ResponseBudget, type ResponseReservation } from './response-budget.js';
import { hasMultilineData, type SseRetention } from './sse-retention.js';

export { sseDataSegments, classifySseRetention, type SseRetention } from './sse-retention.js';
export { pingKeepalive } from './keepalive.js';

export const MAX_SSE_FRAME_BYTES = 1024 * 1024;
const EMPTY_BYTES = new Uint8Array(0);

/** Semantic strings and raw allocation have separate, explicitly transferred lifetimes. */
export interface SseFrame {
  readonly raw: Uint8Array;
  readonly event?: string | undefined;
  readonly data?: string | undefined;
  readonly id?: string | undefined;
  readonly complete: boolean;
  readonly jsonComplete?: boolean | undefined;
  readonly jsonAmbiguous?: boolean | undefined;
  releaseSemantic(): void;
  release(): void;
}

export interface SseEvent {
  readonly event?: string;
  readonly data?: string;
  readonly id?: string;
  readonly retry?: number;
}

/** Bound both retained UTF-16 strings and nonfatal UTF-8 replacement expansion. */
export function decodedStringBytes(raw: Uint8Array): number {
  let units = 0;
  let encoded = 0;
  for (let index = 0; index < raw.length;) {
    const byte = raw[index]!;
    if (byte < 128) { units++; encoded++; index++; continue; }
    const size = byte >= 0xc2 && byte <= 0xdf ? 2 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xf0 && byte <= 0xf4 ? 4 : 0;
    let valid = size > 0 && index + size <= raw.length;
    for (let part = 1; valid && part < size; part++) valid = (raw[index + part]! & 0xc0) === 0x80;
    const second = raw[index + 1] ?? 0;
    if ((byte === 0xe0 && second < 0xa0) || (byte === 0xed && second >= 0xa0) || (byte === 0xf0 && second < 0x90) || (byte === 0xf4 && second >= 0x90)) valid = false;
    if (valid) { units += size === 4 ? 2 : 1; encoded += size; index += size; }
    else { units++; encoded += 3; index++; }
  }
  return Math.max(units * 2, encoded);
}

interface FrameOptions {
  maxFrameBytes?: number;
  budget?: ResponseBudget;
  classifyRetention?: (raw: Uint8Array, partialPrefix?: boolean) => SseRetention;
  potentialReasoning?: boolean;
}

/** Decode the complete frame only after reserving semantic strings and parser temporaries. */
function decode(
  raw: Uint8Array, first: boolean, reasoning: number, budget: ResponseBudget,
): { event?: EventSourceMessage; lease: ResponseReservation } {
  const decoded = decodedStringBytes(raw);
  const subset = reasoning >= raw.byteLength ? decoded : Math.min(decoded, reasoning * 2);
  const lease = budget.reserve(decoded * 2, subset * 2);
  let temporary: ResponseReservation | undefined;
  try {
    const copies = Number(hasMultilineData(raw)) + Number(raw.at(-1) === 13);
    const extra = copies * decoded + 4096;
    temporary = budget.reserve(extra, reasoning ? Math.min(extra, copies * subset + 4096) : 0);
    const skipBom = first && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(skipBom ? raw.subarray(3) : raw);
    let event: EventSourceMessage | undefined;
    const parser = createParser({ onEvent(value) { event = value; } });
    parser.feed(text.endsWith('\r') ? text + '\n' : text);
    return { event, lease };
  } catch (error) { lease.release(); throw error; }
  finally { temporary?.release(); }
}

/** A frame retains its original bytes independently of the parser's semantic strings. */
function makeFrame(
  raw: Uint8Array, rawLease: ResponseReservation, complete: boolean, first: boolean, options: FrameOptions,
): SseFrame {
  const { budget } = rawLease;
  let semantic: ReturnType<typeof decode> | undefined;
  try {
    // Only this individual frame's validation facts cross the consumer boundary.
    const retention = options.classifyRetention?.(raw);
    const reasoning = retention?.reasoningBytes ?? (options.potentialReasoning ? raw.byteLength : 0);
    rawLease.resize(rawLease.bytes + 256, reasoning);
    budget.registerBytes(raw, rawLease);
    if (complete) semantic = decode(raw, first, reasoning, budget);
    const releaseSemantic = () => { semantic?.lease.release(); semantic = undefined; };
    const frame: SseFrame = Object.freeze({
      raw, complete,
      jsonComplete: retention?.jsonComplete,
      jsonAmbiguous: retention?.jsonAmbiguous,
      get event() { return semantic?.event?.event; },
      get data() { return semantic?.event?.data; },
      get id() { return semantic?.event?.id; },
      releaseSemantic,
      release() { releaseSemantic(); rawLease.release(); },
    });
    if (!options.budget) { semantic?.lease.release(); rawLease.release(); }
    return frame;
  } catch (error) { semantic?.lease.release(); rawLease.release(); throw error; }
}

/** A growth reservation overlaps the previous buffer until the copy completes. */
class FrameBuffer {
  private bytes: Uint8Array = EMPTY_BYTES;
  private lease?: ResponseReservation;
  private first = true;
  length = 0;

  constructor(
    private readonly budget: ResponseBudget,
    private readonly maximum: number,
    private readonly options: FrameOptions,
  ) {}

  append(byte: number, input?: ResponseReservation): void {
    if (this.length === this.maximum) throw new RangeError('SSE frame exceeds byte limit');
    if (this.length === this.bytes.length) {
      const capacity = Math.min(this.maximum, Math.max(128, this.bytes.length * 2));
      const potential = this.options.potentialReasoning && (this.lease?.reasoning ?? input?.reasoning ?? 0) > 0;
      const grown = this.budget.reserve(capacity, potential ? capacity : 0);
      try {
        const bytes = new Uint8Array(capacity);
        bytes.set(this.bytes);
        this.bytes = bytes;
      } catch (error) { grown.release(); throw error; }
      this.lease?.release();
      this.lease = grown;
    }
    this.bytes[this.length++] = byte;
  }

  get isBom(): boolean {
    return this.first && this.length === 3 && this.bytes[0] === 0xef && this.bytes[1] === 0xbb && this.bytes[2] === 0xbf;
  }

  finish(complete: boolean): SseFrame {
    if (!this.lease) throw new Error('Missing SSE allocation');
    const raw = this.bytes.subarray(0, this.length);
    const lease = this.lease;
    this.lease = undefined;
    this.clear();
    const frame = makeFrame(raw, lease, complete, this.first, this.options);
    this.first = false;
    return frame;
  }

  clear(): void {
    this.bytes = EMPTY_BYTES;
    this.length = 0;
    this.lease?.release();
    this.lease = undefined;
  }
}

/** Pull-based framing reserves every allocation before copying, decoding or constructing data. */
export function parseSse(source: ReadableStream<Uint8Array>, options: FrameOptions = {}): ReadableStream<SseFrame> {
  const maximum = options.maxFrameBytes ?? MAX_SSE_FRAME_BYTES;
  if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > MAX_SSE_FRAME_BYTES) throw new RangeError('SSE frame limit must be between 1 and 1048576 bytes');
  const budget = options.budget ?? new ResponseBudget(MAX_RESPONSE_BYTES, MAX_REASONING_BYTES);
  const managed = options.budget !== undefined;
  const reader = source.getReader();
  const buffer = new FrameBuffer(budget, maximum, options);
  let input: ResponseReservation | undefined;
  let lineLength = 0;
  let pendingCr = false;
  let chunk: Uint8Array = EMPTY_BYTES;
  let offset = 0;
  let ended = false;
  let stopped = false;
  let readerReleased = false;
  const releaseReader = (): void => { if (!readerReleased) { readerReleased = true; reader.releaseLock(); } };

  function releaseInput(): void { chunk = EMPTY_BYTES; input?.release(); input = undefined; offset = 0; }
  function cleanup(): void {
    releaseInput();
    buffer.clear();
    if (!managed) budget.close();
  }

  function finish(complete: boolean): SseFrame {
    if (offset === chunk.length) releaseInput();
    return buffer.finish(complete);
  }

  async function stop(reason: unknown): Promise<void> {
    if (stopped) return;
    stopped = true;
    cleanup();
    try { await reader.cancel(reason); } catch { /* Preserve the original failure. */ }
    finally { releaseReader(); }
  }

  return new ReadableStream<SseFrame>({
    async pull(controller) {
      try {
        while (!stopped) {
          if (pendingCr && (offset < chunk.length || ended)) {
            pendingCr = false;
            if (offset < chunk.length && chunk[offset] === 10) buffer.append(chunk[offset++]!, input);
            const blank = lineLength === 0;
            lineLength = 0;
            if (blank) { controller.enqueue(finish(true)); return; }
          }
          if (offset === chunk.length) {
            releaseInput();
            if (ended) {
              const frame = buffer.length > 0 ? finish(false) : undefined;
              stopped = true;
              releaseReader();
              cleanup();
              if (frame) controller.enqueue(frame);
              controller.close(); return;
            }
            const result = await reader.read();
            if (stopped) return;
            ended = result.done;
            if (result.value) {
              input = budget.claimBytes(result.value);
              if (options.potentialReasoning) {
                // Aggregate input facts reserve bytes only; they never validate a yielded frame.
                const reasoning = options.classifyRetention?.(result.value, buffer.length > 0).reasoningBytes ?? result.value.byteLength;
                input.resize(input.bytes, reasoning);
              }
              chunk = result.value;
            }
            offset = 0;
            continue;
          }
          const byte = chunk[offset++]!;
          buffer.append(byte, input);
          if (byte === 13) pendingCr = true;
          else if (byte === 10) {
            const blank = lineLength === 0; lineLength = 0;
            if (blank) { controller.enqueue(finish(true)); return; }
          } else {
            lineLength++;
            if (buffer.isBom) lineLength = 0;
          }
        }
      } catch (error) {
        controller.error(error);
        await stop(error);
      }
    },
    cancel: stop,
  }, { highWaterMark: 0 });
}

/** A semantic field may never introduce another SSE line or frame. */
export function assertSseField(field: 'event' | 'id', value: unknown): asserts value is string {
  if (typeof value !== 'string' || /[\r\n]/u.test(value) || (field === 'id' && value.includes('\0'))) throw new TypeError('Invalid SSE field');
}

export function encodeEvent(value: Record<string, unknown>): Uint8Array {
  const type = value.type;
  assertSseField('event', type);
  return new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
}

/** Only newly constructed semantic events are encoded; original frames stay raw. */
export function encodeSse(frame: SseFrame | SseEvent): Uint8Array {
  if ('raw' in frame) return frame.raw;
  const lines: string[] = [];
  for (const field of ['event', 'id'] as const) {
    const value = frame[field];
    if (value !== undefined) {
      assertSseField(field, value);
      lines.push(`${field}: ${value}`);
    }
  }
  if (frame.retry !== undefined) {
    if (!Number.isSafeInteger(frame.retry) || frame.retry < 0) throw new TypeError('Invalid SSE retry');
    lines.push(`retry: ${frame.retry}`);
  }
  if (frame.data !== undefined) {
    for (const line of frame.data.split(/\r\n|\r|\n/u)) lines.push(`data: ${line}`);
  }
  return new TextEncoder().encode(`${lines.join('\n')}\n\n`);
}
