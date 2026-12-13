import type { Config } from '../config/schema.js';
import { upstreamErrorResponse } from './errors.js';

const hopHeaders = [
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'host', 'content-length',
];

function endToEndHeaders(source: Headers): Headers {
  const excluded = new Set(hopHeaders);
  for (const name of (source.get('connection') ?? '').split(',')) {
    excluded.add(name.trim().toLowerCase());
  }
  const result = new Headers();
  for (const [name, value] of source) {
    if (!excluded.has(name) && !name.startsWith('proxy-') && name !== 'set-cookie') {
      result.append(name, value);
    }
  }
  if (!excluded.has('set-cookie')) {
    for (const cookie of source.getSetCookie()) result.append('set-cookie', cookie);
  }
  return result;
}

function targetUrl(base: string, path: string): string {
  // Never resolve a client-supplied //path against the upstream: that could
  // change the destination and expose the already-replaced credentials.
  const target = new URL(base);
  const basePath = target.pathname.replace(/\/$/, '');
  const relativePath = /\/v1$/.test(basePath) && /^\/v1(?:\/|\?|$)/.test(path) ? path.slice(3) : path;
  const suffix = relativePath.startsWith('/') || relativePath.startsWith('?') || relativePath === ''
    ? relativePath : `/${relativePath}`;
  return `${target.origin}${basePath}${suffix}`;
}

interface UpstreamOptions {
  signal?: AbortSignal;
  onError?: (status: 502 | 504) => void;
}

function requestInit(request: Request, signal: AbortSignal): RequestInit {
  const headers = endToEndHeaders(request.headers);
  headers.set('accept-encoding', 'identity');
  // Return redirects as received. Never send credentials to a second target.
  const init: RequestInit & { duplex?: 'half' } = { method: request.method, headers, signal, redirect: 'manual' };
  if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  return init;
}

function responseInit(response: Response): ResponseInit {
  const headers = endToEndHeaders(response.headers);
  // Node fetch decodes these even when an upstream ignores identity.
  const encoding = headers.get('content-encoding')?.toLowerCase();
  if (encoding && /^(?:(?:x-)?gzip|deflate|br)(?:\s*,\s*(?:(?:x-)?gzip|deflate|br))*$/.test(encoding)) {
    headers.delete('content-encoding');
  }
  return { status: response.status, statusText: response.statusText, headers };
}

/** A transfer owns its connection and the reader from the first byte through EOF or cancellation. */
class UpstreamTransfer {
  private readonly cancellation = new AbortController();
  private readonly downstream: AbortSignal;
  private timedOut = false;
  private reader?: ReadableStreamDefaultReader<Uint8Array>;

  constructor(signal: AbortSignal, private readonly limits: Config['limits'], private readonly options?: UpstreamOptions) {
    this.downstream = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
  }

  private async timed<T>(milliseconds: number, work: () => Promise<T>): Promise<T> {
    const timer = setTimeout(() => {
      this.timedOut = true;
      this.cancellation.abort();
    }, Math.min(milliseconds, 2_147_483_647));
    timer.unref();
    try { return await work(); } finally { clearTimeout(timer); }
  }

  connect(request: Request, url: string): Promise<Response> {
    const signal = AbortSignal.any([this.downstream, this.cancellation.signal]);
    const init = requestInit(request, signal);
    return this.timed(this.limits.upstream_connect_timeout_ms, () => fetch(url, init));
  }

  reportFailure(): 502 | 504 {
    const status = this.timedOut ? 504 : 502;
    // Never log URLs, credentials, request bodies or arbitrary exception values.
    if (!this.downstream.aborted) {
      if (this.options?.onError) this.options.onError(status);
      else console.error(status === 504 ? 'Upstream request timed out (504)' : 'Upstream connection failed (502)');
    }
    return status;
  }

  async cancel(): Promise<void> {
    const reader = this.reader;
    this.reader = undefined;
    this.cancellation.abort();
    if (!reader) return;
    try { await reader.cancel(); } catch { /* The transport may already have failed. */ }
    finally { reader.releaseLock(); }
  }

  private async read(reader: ReadableStreamDefaultReader<Uint8Array>) {
    const chunk = await this.timed(this.limits.upstream_read_timeout_ms, () => reader.read());
    if (chunk.done && this.reader) {
      this.reader = undefined;
      reader.releaseLock();
    }
    return chunk;
  }

  async body(source: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array> | null> {
    const reader = source.getReader();
    this.reader = reader;
    // Prime exactly one chunk so an initial timeout can still become HTTP 504.
    const first = await this.read(reader);
    if (first.done) return null;
    let initial: Uint8Array | undefined = first.value;
    let disconnect: () => void;
    const cleanup = () => {
      initial = undefined;
      this.downstream.removeEventListener('abort', disconnect);
    };
    const cancel = () => {
      cleanup();
      return this.cancel();
    };
    return new ReadableStream<Uint8Array>({
      start: controller => {
        // A stalled downstream might never pull again to notice the fetch abort.
        disconnect = () => {
          controller.error(new Error('Upstream stream closed'));
          void cancel();
        };
        if (this.downstream.aborted) disconnect();
        else this.downstream.addEventListener('abort', disconnect, { once: true });
      },
      pull: async controller => {
        if (initial !== undefined) {
          controller.enqueue(initial);
          initial = undefined;
          return;
        }
        try {
          const chunk = await this.read(reader);
          if (chunk.done) { cleanup(); controller.close(); }
          else controller.enqueue(chunk.value);
        } catch {
          if (!this.reader) return; // Reader cancellation raced this pull.
          const status = this.reportFailure();
          // HTTP status is already committed. Propagate only a fixed safe stream error.
          controller.error(new Error(status === 504 ? 'Upstream read timed out' : 'Upstream stream closed'));
          await cancel();
        }
      },
      cancel,
    }, { highWaterMark: 0 });
  }
}

export async function forwardUpstream(
  request: Request,
  upstream: Config['upstreams'][string],
  path: string,
  config: Config,
  options?: UpstreamOptions,
): Promise<Response> {
  const transfer = new UpstreamTransfer(request.signal, config.limits, options);
  try {
    const response = await transfer.connect(request, targetUrl(upstream.base_url, path));
    const init = responseInit(response);
    const body = response.body && await transfer.body(response.body);
    return new Response(body, init);
  } catch {
    const status = transfer.reportFailure();
    await transfer.cancel();
    return upstreamErrorResponse(status);
  }
}
