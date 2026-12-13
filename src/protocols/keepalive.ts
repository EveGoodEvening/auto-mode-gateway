interface Ownership {
  delivered(bytes: Uint8Array): void;
  discarded(bytes: Uint8Array): void;
  ping?(bytes: Uint8Array): void;
}

interface Keepalive {
  setHeld(held: boolean): void;
  wrap(source: ReadableStream<Uint8Array>, ownership?: Ownership): ReadableStream<Uint8Array>;
  close(): void;
}

const KEEPALIVE_FRAME = new TextEncoder().encode(': ping\n\n');

/** Wrap the final serialized byte stream; ticks never accumulate without demand. */
export function pingKeepalive(
  intervalMs: number,
  format: Uint8Array | (() => Uint8Array) = KEEPALIVE_FRAME,
): Keepalive {
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) throw new RangeError('Invalid keepalive interval');
  let held = false;
  let closed = false;
  let wrapped = false;
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const changed = () => { clear(); wake?.(); wake = undefined; };
  return {
    setHeld(value) { held = value; changed(); },
    close() { closed = true; held = false; changed(); },
    wrap(source, ownership) {
      if (wrapped || closed) throw new TypeError('Keepalive wrapper is single-use');
      wrapped = true;
      const reader = source.getReader();
      let stopped = false;
      let reading = false;
      let result: ReadableStreamReadResult<Uint8Array> | undefined;
      let failure: { error: unknown } | undefined;

      // One in-flight read survives any number of ticks. Demand gates each subsequent read.
      function startRead() {
        if (reading || result || failure) return;
        reading = true;
        void reader.read().then(value => {
          reading = false;
          if (stopped) {
            if (!value.done) ownership?.discarded(value.value);
          } else {
            result = value;
            wake?.();
          }
        }, (error: unknown) => {
          reading = false;
          failure = { error };
          wake?.();
        });
      }

      async function stop(reason: unknown) {
        if (stopped) return;
        stopped = true;
        closed = true;
        changed();
        if (result && !result.done) ownership?.discarded(result.value);
        result = undefined;
        try { await reader.cancel(reason); } finally { reader.releaseLock(); }
      }

      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            while (!stopped) {
              const signal = Promise.withResolvers<'changed' | 'ping'>();
              wake = () => signal.resolve('changed');
              startRead();
              if (failure !== undefined) throw failure.error;
              if (result === undefined) {
                if (held && !closed) timer = setTimeout(() => signal.resolve('ping'), intervalMs);
                const reason = await signal.promise;
                clear();
                wake = undefined;
                if (stopped) return;
                if (reason !== 'ping' || !held || closed) continue;
                const ping = typeof format === 'function' ? format() : format;
                try { controller.enqueue(ping); } finally { ownership?.ping?.(ping); }
                return;
              }
              const next = result;
              result = undefined;
              wake = undefined;
              if (next.done) {
                stopped = true;
                closed = true;
                reader.releaseLock();
                controller.close();
              } else {
                try { controller.enqueue(next.value); ownership?.delivered(next.value); }
                catch (error) { ownership?.discarded(next.value); throw error; }
              }
              return;
            }
          } catch (error) {
            controller.error(error);
            await stop(error);
          }
        },
        cancel: stop,
      }, { highWaterMark: 0 });
    },
  };
}
