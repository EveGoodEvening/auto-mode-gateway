import type { Config } from '../../config/schema.js';
import { record } from '../../domain/record.js';
import { authenticateMessages, messagesTarget, pinMessagesRouting, type TargetFamily } from '../../http/trusted-messages.js';

const CLASSIFIER_PREFIX = 'You are a security monitor for autonomous AI coding agents';
type ObjectValue = Record<string, unknown>;

function hasNoTools(body: ObjectValue): boolean {
  return !Object.hasOwn(body, 'tools') || (Array.isArray(body.tools) && body.tools.length === 0);
}

/** Only absent or explicitly empty tools satisfy the source's no-tools condition. */
export function isClassifierRequest(body: unknown): boolean {
  return record(body) && hasNoTools(body) && Array.isArray(body.system)
    && body.system.some((block: unknown) => record(block) && block.type === 'text'
      && typeof block.text === 'string' && block.text.startsWith(CLASSIFIER_PREFIX));
}

export function isSuspectedClassifierRequest(body: unknown): boolean {
  return record(body) && hasNoTools(body) && !isClassifierRequest(body)
    && Array.isArray(body.stop_sequences)
    && body.stop_sequences.some((stop: unknown) => stop === '</block>' || stop === '</severity>');
}

export interface PreparedClassifierTarget {
  url: URL;
  headers: Headers;
  body: Uint8Array;
}

function mapModel(model: unknown, family: TargetFamily, overrides: Record<string, string> | undefined): string {
  if (typeof model !== 'string' || !model) throw new Error('Classifier request has no model');
  const mapped = overrides && Object.hasOwn(overrides, model) ? overrides[model] : undefined;
  if (family === 'explicit') {
    if (!mapped?.trim()) throw new Error('Unknown classifier target requires an explicit model_map entry');
    return mapped;
  }
  const bare = /^claude-(?:sonnet|haiku|opus)-\d+(?:-\d+)?(?:-\d{8})?$/;
  const slug = /^anthropic\/claude-(?:sonnet|haiku|opus)-\d+(?:\.\d+)?(?:-\d{8})?$/;
  if (family === 'cloudflare' || family === 'anthropic') {
    const result = mapped ?? model;
    if (!bare.test(result)) throw new Error('Classifier target requires a bare Claude model ID');
    return result;
  }
  const result = mapped ?? (slug.test(model) ? model : model.replace(
    /^claude-(sonnet|haiku|opus)-(\d+)(?:-(\d{1,3}))?(-\d{8})?$/,
    (_match, name: string, major: string, minor: string | undefined, date: string | undefined) =>
      `anthropic/claude-${name}-${major}${minor ? `.${minor}` : ''}${date ?? ''}`,
  ));
  if (!slug.test(result)) throw new Error('Classifier target requires an Anthropic Claude model slug');
  return result;
}

/** Pure preparation: undefined means relay; any matched-target error must fail closed, not retry the relay. */
export function prepareClassifierTarget(
  body: unknown,
  incomingHeaders: Headers,
  config: Pick<Config, 'classifier_reroute' | 'decision'>,
): PreparedClassifierTarget | undefined {
  if (!config.classifier_reroute.enabled || !isClassifierRequest(body)) return undefined;
  if (!record(body)) return undefined;
  const provider = config.decision.second_stage;
  if (!provider) throw new Error('Trusted classifier provider is not configured');
  const { url, family } = messagesTarget(provider.base_url);
  const model = mapModel(body.model, family, config.classifier_reroute.model_map);
  // Allowlist client protocol headers, never transport client/relay auth, cookies or arbitrary key headers.
  const headers = new Headers();
  for (const name of ['accept', 'anthropic-version', 'anthropic-beta']) {
    const value = incomingHeaders.get(name);
    if (value !== null) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(provider.headers ?? {})) headers.set(name, value);
  authenticateMessages(headers, family, provider.api_key);

  // Only model/routing pin change. Nested source content is never normalized or reconstructed.
  const prepared: ObjectValue = { ...body, model };
  pinMessagesRouting(prepared, family, provider.pin ?? {});
  return { url, headers, body: new TextEncoder().encode(JSON.stringify(prepared)) };
}
