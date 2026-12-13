import type { HttpBindings } from '@hono/node-server';
import type { Logger } from 'pino';

type Outgoing = HttpBindings['outgoing'] | undefined;

export function disconnectController(outgoing: Outgoing): AbortController {
  const controller = new AbortController();
  const disconnect = () => {
    if (!outgoing?.writableFinished) controller.abort();
  };
  const finished = () => outgoing?.off('close', disconnect);
  outgoing?.once('close', disconnect);
  outgoing?.once('finish', finished);
  return controller;
}

/** Contain deferred parser failures at the last boundary before the Node transport. */
export function safeResponseBody(response: Response, logger: Logger, outgoing: Outgoing): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let canceled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (canceled) return;
        if (chunk.done) {
          reader.releaseLock();
          controller.close();
        } else controller.enqueue(chunk.value);
      } catch {
        if (canceled) return;
        // Body failures occur after Hono's handler error boundary. Never hand
        // parser diagnostics, causes or attached input to the Node adapter.
        logger.error('Response stream failed');
        const failure = new Error('Response stream failed');
        controller.error(failure);
        // Its initial-read lookahead can otherwise turn rejection into clean
        // EOF; close the actual transport with only this fresh safe error.
        outgoing?.destroy(failure);
        try { await reader.cancel(failure); } catch { /* The body already failed. */ }
        finally { reader.releaseLock(); }
      }
    },
    async cancel() {
      canceled = true;
      try { await reader.cancel(new Error('Response stream canceled')); }
      catch {
        logger.error('Response stream cancellation failed');
        throw new Error('Response stream cancellation failed');
      } finally { reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
