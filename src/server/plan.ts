import type { AuditLogger } from '../audit/logger.js';
import type { Config } from '../config/schema.js';
import type { RequestContext } from '../domain/request.js';
import { createClaudeDeliveryState, prepareAnthropicRequest } from '../protocols/anthropic/adapter.js';
import {
  isClassifierRequest, isSuspectedClassifierRequest, prepareClassifierTarget,
} from '../protocols/anthropic/classifier-fingerprint.js';
import { inspectRequest } from '../protocols/request-context.js';
import { buildUpstreamHeaders, createClientIdentity } from './auth.js';
import { errorResponse } from './errors.js';
import { isGenerationRoute, type ResolvedRoute } from './router.js';

interface Target {
  upstream: ResolvedRoute['upstream'];
  pathname: string;
  headers: Headers;
  body?: Uint8Array<ArrayBuffer>;
}

export interface Generation {
  route: ResolvedRoute['route'];
  context: RequestContext & { source: NonNullable<RequestContext['source']> };
  inferStream: boolean;
  delivery: 'native' | 'rewrite';
  onNativeDelivered(): void;
}

type Plan =
  | { kind: 'passthrough' | 'classifier'; target: Target }
  | { kind: 'generation'; target: Target; generation: Generation }
  | { kind: 'reject'; response: Response };

function sourceMetadata(headers: Headers, route: string, identity?: string) {
  const session_id = headers.get('x-session-id') ?? headers.get('x-claude-code-session-id') ?? undefined;
  const agent_version = /\bclaude-(?:cli|code)\/(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?:\s|$)/i.exec(headers.get('user-agent') ?? '')?.[1];
  return { headers, route, identity, session_id, agent_version };
}

/** Select the destination and delivery contract together, before opening the upstream. */
export function createRequestPlanner(config: Config, audit: AuditLogger) {
  const identify = createClientIdentity(config.auth);
  const deliveryState = createClaudeDeliveryState();

  return function planRequest(
    request: Request, resolved: ResolvedRoute, search: string, body?: Uint8Array<ArrayBuffer>,
  ): Plan {
    const { route, upstream } = resolved;
    const target: Target = {
      upstream, pathname: resolved.pathname + search, body,
      headers: buildUpstreamHeaders(request.headers, upstream, config.auth.mode),
    };
    if (!isGenerationRoute(request.method, resolved)) return { kind: 'passthrough', target };

    const source = sourceMetadata(new Headers(request.headers), route.prefix, identify(request.headers));
    const scope = { identity: source.identity, route: source.route, session: source.session_id, version: source.agent_version };
    const inspected = body && inspectRequest(route.protocol, body);
    const context = { ...(inspected?.context ?? { stream: false }), source };
    const generation: Generation = {
      route, context, inferStream: !inspected, delivery: 'rewrite',
      onNativeDelivered: () => deliveryState.nativeDelivered(scope),
    };

    if (body) {
      // Invalid JSON still goes to the relay for validation using the original bytes.
      const parsed = inspected?.value;
      const anthropic = route.protocol === 'anthropic-messages';
      if (anthropic) {
        deliveryState.observeRequest(scope, isClassifierRequest(parsed));
        generation.delivery = deliveryState.select(context, scope, route);
        if (isSuspectedClassifierRequest(parsed)) {
          void audit.appendEvent({
            event: 'suspected_classifier', route: route.prefix, protocol: route.protocol, session_id: source.session_id,
          });
        }
      }

      // Classifier fingerprinting applies to every generation endpoint.
      let trusted;
      try { trusted = prepareClassifierTarget(parsed, request.headers, config); }
      catch { return { kind: 'reject', response: errorResponse(502, 'api_error', 'Trusted classifier target is unavailable') }; }
      if (trusted) {
        return {
          kind: 'classifier',
          target: {
            upstream: { ...upstream, base_url: trusted.url.origin, api_key: undefined, extra_headers: undefined },
            pathname: trusted.url.pathname + trusted.url.search, headers: trusted.headers,
            body: trusted.body as Uint8Array<ArrayBuffer>,
          },
        };
      }
      if (anthropic) {
        const prepared = prepareAnthropicRequest(body, target.headers, context, upstream, config.gate.mode, parsed);
        target.body = prepared.body;
        target.headers = prepared.headers;
      }
    }
    return { kind: 'generation', target, generation };
  };
}
