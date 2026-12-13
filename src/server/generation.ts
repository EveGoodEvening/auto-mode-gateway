import type { Config } from '../config/schema.js';
import { record } from '../domain/record.js';
import type { RequestProtocol } from '../domain/request.js';
import { normalizeToolCall } from '../gate/normalize/index.js';
import type { Gate, GateContext } from '../gate/types.js';
import type { EffectivePolicy } from '../policy/effective.js';
import { generationMedia } from '../protocols/adapter.js';
import { anthropicAdapter } from '../protocols/anthropic/adapter.js';
import { DECISION_TIMEOUT_MS } from '../protocols/limits.js';
import { chatAdapter } from '../protocols/openai-chat/adapter.js';
import { responsesAdapter } from '../protocols/openai-responses/adapter.js';
import type { ProtocolAdapter } from '../protocols/types.js';
import { errorResponse } from './errors.js';
import type { Generation } from './plan.js';

const adapters = {
  'anthropic-messages': anthropicAdapter,
  'openai-chat': chatAdapter,
  'openai-responses': responsesAdapter,
} satisfies Record<RequestProtocol, ProtocolAdapter>;

/** Only normalization needs the tool declarations. Never put the full request in the gate. */
function gateContext({ route, context, delivery }: Generation, mode: Config['gate']['mode']): GateContext {
  const client = record(context.classifier_context) ? context.classifier_context : {};
  const workdir = typeof client.live_cwd === 'string' ? client.live_cwd : undefined;
  const { headers, session_id } = context.source;
  return {
    project_dir: route.project_dirs?.[0] ?? workdir,
    workdir,
    trusted_directories: Array.isArray(client.trusted_directories)
      ? client.trusted_directories.filter((value): value is string => typeof value === 'string') : [],
    lastUserText: context.lastUserText,
    route: route.prefix,
    protocol: route.protocol,
    // These are audit hints only. Leave the text intact until after redaction.
    agent_hint: [headers.get('user-agent'), headers.get('x-claude-code-request-class')].filter(Boolean).join(' ') || undefined,
    session_id,
    delivery: mode === 'shadow' ? 'shadow' : delivery === 'native' ? 'safeguard' : 'rewrite',
  };
}

async function rejectGeneration(response: Response, controller: AbortController, message: string) {
  controller.abort();
  await response.body?.cancel().catch(() => {});
  return errorResponse(502, 'api_error', message);
}

export function createGenerationHandler(config: Config, gate: Gate, policy: EffectivePolicy, hasBroker: boolean) {
  const observations = new Set<Promise<void>>();
  const humanWait = config.gate.mode === 'enforce' && hasBroker ? config.human_approval.timeout_ms : 0;

  async function transform(
    generation: Generation, response: Response, controller: AbortController, signal: AbortSignal,
  ): Promise<Response> {
    const { mode, hold_keepalive_ms } = config.gate;
    // A downstream SDK can follow redirects to an opaque route, even with manual upstream fetch.
    if (mode === 'enforce' && response.status >= 300 && response.status < 400) {
      return rejectGeneration(response, controller, 'Upstream generation redirects are not supported');
    }
    if (!response.ok) return response;
    const media = generationMedia(response);
    if (!media) return rejectGeneration(response, controller, 'Unsupported upstream generation content type');

    const { context, route, delivery, onNativeDelivered } = generation;
    if (generation.inferStream) context.stream = media === 'text/event-stream';
    const curated = gateContext(generation, mode);
    return adapters[route.protocol].transformResponse(response, context, {
      signal, mode, delivery, holdKeepaliveMs: hold_keepalive_ms, onNativeDelivered,
      // Every sequential human wait has its own budget. Collection deadlines are independent.
      decisionTimeoutMs: DECISION_TIMEOUT_MS + humanWait,
      decisionExtensionMs: humanWait,
      trackObservation(work) {
        const settled = work.catch(() => {});
        observations.add(settled);
        void settled.then(() => observations.delete(settled));
      },
      onToolCall(call, _context, signal) {
        const action = normalizeToolCall(route.protocol, call, { ...curated, request: context }, route, policy);
        return gate.decide(action, { ...curated, signal });
      },
    });
  }

  return {
    transform,
    async drain() {
      while (observations.size > 0) await Promise.all([...observations]);
      await gate.flushAudit();
    },
  };
}
