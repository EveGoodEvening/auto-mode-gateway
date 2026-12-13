import { ResponseError } from './errors.js';
import { MAX_RESPONSE_BYTES, MAX_REASONING_BYTES } from './limits.js';
import { ResponseBudget, type ResponseAccounting, type ResponseReservation } from './response-budget.js';
import type { AdapterOptions, RequestContext } from './types.js';

/** Observations are capped and detached: shadow never delays or changes original delivery. */
export function shadowStream(
  source: ReadableStream<Uint8Array>,
  observe: (source: ReadableStream<Uint8Array>, budget: ResponseBudget, signal: AbortSignal) => Promise<unknown>,
  trackObservation?: (work: Promise<void>) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let readerReleased = false;
  const releaseReader = (): void => { if (!readerReleased) { readerReleased = true; reader.releaseLock(); } };
  const budget = new ResponseBudget(MAX_RESPONSE_BYTES, MAX_REASONING_BYTES);
  budget.reserve(1024);
  const cancellation = new AbortController();
  const queue = new Map<number, Uint8Array>();
  let head = 0;
  let tail = 0;
  let queuedBytes = 0;
  let ended = false;
  let stopped = false;
  let wake: (() => void) | undefined;
  const stop = (reason: unknown): void => {
    if (stopped) return;
    stopped = true;
    cancellation.abort(reason);
    for (const [index, bytes] of queue) {
      queue.delete(index);
      queuedBytes -= bytes.byteLength;
      budget.releaseBytes(bytes);
    }
    wake?.();
    wake = undefined;
  };
  const observed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!queue.size && !ended && !stopped) {
        const notification = Promise.withResolvers<void>();
        wake = notification.resolve;
        await notification.promise;
      }
      if (stopped) { controller.error(cancellation.signal.reason); return; }
      const bytes = queue.get(head);
      if (bytes) { queue.delete(head++); queuedBytes -= bytes.byteLength; controller.enqueue(bytes); }
      else controller.close();
    },
    cancel(reason) { stop(reason); },
  }, { highWaterMark: 0 });
  const work = Promise.resolve().then(() => observe(observed, budget, cancellation.signal)).then(() => {}, () => {}).finally(() => {
    stop(new ResponseError('Shadow observation ended'));
    budget.close();
  });
  try { trackObservation?.(work); } catch { /* Bookkeeping cannot affect delivery. */ }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let original: ResponseReservation | undefined;
      try {
        const item = await reader.read();
        if (item.done) {
          ended = true;
          wake?.();
          wake = undefined;
          releaseReader();
          controller.close();
          return;
        }
        if (!stopped) {
          let copied: ResponseReservation | undefined;
          try {
            if (queuedBytes + item.value.byteLength > MAX_RESPONSE_BYTES / 2) throw new ResponseError('Shadow observer too slow');
            original = budget.reserve(item.value.byteLength, item.value.byteLength);
            copied = budget.reserve(item.value.byteLength + 256, item.value.byteLength);
            const bytes = item.value.slice();
            budget.registerBytes(bytes, copied);
            queue.set(tail++, bytes);
            queuedBytes += bytes.byteLength;
            copied = undefined;
            wake?.();
            wake = undefined;
          } catch (error) {
            copied?.release();
            stop(error);
          }
        }
        controller.enqueue(item.value);
      } catch (error) {
        stop(error); controller.error(error);
        if (!readerReleased) { try { await reader.cancel(error); } catch { /* Preserve the delivery failure. */ } finally { releaseReader(); } }
      }
      finally { original?.release(); }
    },
    async cancel(reason) { stop(reason); if (!readerReleased) { try { await reader.cancel(reason); } catch { /* Cancellation is terminal. */ } finally { releaseReader(); } } },
  }, { highWaterMark: 0 });
}

function observationOptions(options: AdapterOptions, signal: AbortSignal): AdapterOptions {
  return {
    ...options, mode: 'enforce', signal: AbortSignal.any([options.signal, signal]),
    // A hypothetical delivery must not influence subsequent client requests.
    onNativeDelivered: undefined,
  };
}

export function observeStream(
  source: ReadableStream<Uint8Array>, context: RequestContext, options: AdapterOptions,
  transform: (source: ReadableStream<Uint8Array>, context: RequestContext, options: AdapterOptions,
    accounting: ResponseAccounting) => ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  return shadowStream(source, async (observed, budget, signal) => {
    const body = transform(observed, context, observationOptions(options, signal), { budget });
    for await (const chunk of body) void chunk;
  }, options.trackObservation);
}

export function observeJson(
  response: Response, context: RequestContext, options: AdapterOptions,
  transform: (response: Response, context: RequestContext, options: AdapterOptions,
    accounting: ResponseAccounting) => Promise<Response>,
): Response {
  if (!response.body) return response;
  const body = shadowStream(response.body, async (source, budget, signal) => {
    const input = new Response(source, { headers: { 'content-type': 'application/json' } });
    const output = await transform(input, context, observationOptions(options, signal), { budget });
    await output.body?.cancel();
  }, options.trackObservation);
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
