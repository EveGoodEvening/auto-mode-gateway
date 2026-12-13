import type { AdapterOptions, ProtocolAdapter, RequestContext } from './types.js';

export function generationMedia(response: Response) {
  const media = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (media === 'application/json' || media === 'text/event-stream') return media;
  return undefined;
}

interface AdapterSpec {
  extractRequest: ProtocolAdapter['extractRequest'];
  stream(source: ReadableStream<Uint8Array>, context: RequestContext, options: AdapterOptions): ReadableStream<Uint8Array>;
  nonstream: ProtocolAdapter['transformResponse'];
  unsupportedMedia(): Error;
  missingBody?(): Error;
}

/** HTTP framing is shared. Each protocol owns its validation, rewrite and delivery order. */
export function createAdapter(spec: AdapterSpec): ProtocolAdapter {
  return {
    extractRequest: spec.extractRequest,
    async transformResponse(response, context, options) {
      if (!response.body) {
        if (spec.missingBody) throw spec.missingBody();
        return response;
      }
      switch (generationMedia(response)) {
        case 'text/event-stream': {
          const headers = new Headers(response.headers);
          if (options.mode !== 'shadow') headers.delete('content-length');
          const body = spec.stream(response.body, context, options);
          return new Response(body, { status: response.status, statusText: response.statusText, headers });
        }
        case 'application/json':
          return spec.nonstream(response, context, options);
        default:
          void response.body.cancel().catch(() => undefined);
          throw spec.unsupportedMedia();
      }
    },
  };
}
