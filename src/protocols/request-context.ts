import { record } from '../domain/record.js';
import { extractLatestUserText, type RequestContext, type RequestProtocol } from '../domain/request.js';

export { extractLatestUserText } from '../domain/request.js';

/** Pure metadata projection of original request bytes, shared by protocol adapters. */
export function extractRequestContext(protocol: RequestProtocol, body: Uint8Array): RequestContext | undefined {
  return inspectRequest(protocol, body)?.context;
}

/** Parse once for routing, classifier detection and projection. Never forward the parsed view. */
export function inspectRequest(protocol: RequestProtocol, body: Uint8Array) {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { return undefined; }
  if (!record(value)) return undefined;
  const context: RequestContext = { stream: value.stream === true, lastUserText: '' };
  if (typeof value.model === 'string') context.model = value.model;
  if (Array.isArray(value.tools)) context.tools = value.tools;
  if (protocol === 'openai-responses') {
    context.system = value.instructions;
    if (typeof value.input === 'string') context.lastUserText = value.input;
    else if (Array.isArray(value.input)) {
      context.messages = value.input;
      context.lastUserText = extractLatestUserText(value.input, ['input_text']);
    }
  } else {
    if (Array.isArray(value.messages)) {
      context.messages = value.messages;
      context.lastUserText = extractLatestUserText(value.messages, ['text']);
    }
    if (protocol === 'anthropic-messages') {
      context.system = value.system;
      context.safeguards = value.safeguards;
      if (Array.isArray(value.safeguards)) {
        const safeguard = value.safeguards.find((entry: unknown) => record(entry) && entry.type === 'dangerous_tool_use');
        if (record(safeguard)) context.classifier_context = safeguard.classifier_context;
      }
    }
  }
  return { value, context };
}
