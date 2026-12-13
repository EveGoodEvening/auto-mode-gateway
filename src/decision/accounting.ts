import { record } from '../domain/record.js';
import { DecisionError, type DecisionUsage, type ProviderConfig } from './types.js';

/** Missing counts are unknown. Invalid counts invalidate the provider response. */
export function parseUsage(value: unknown): DecisionUsage {
  const usage: DecisionUsage = {};
  if (value === undefined) return usage;
  if (!record(value)) throw new DecisionError('invalid_response');
  for (const key of ['input_tokens', 'output_tokens'] as const) {
    const count = value[key];
    if (count === undefined) continue;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new DecisionError('invalid_response');
    usage[key] = count;
  }
  return usage;
}

/** https://docs.typesafe.ai/models: Jev 1.13/1.14 charge input only; output is free. */
export function estimateCost(config: ProviderConfig, usage: DecisionUsage, model = config.model): number | null {
  const knownJev = /^(?:typesafe\/)?jev-(?:latest|1\.(?:13|14)(?:\.0)?)$/;
  const jev = knownJev.test(model) && knownJev.test(config.model);
  const inputPrice = config.pricing?.input_usd_per_million ?? (jev ? 0.042 : undefined);
  const outputPrice = config.pricing?.output_usd_per_million ?? (jev ? 0 : undefined);
  if (usage.input_tokens === undefined || inputPrice === undefined) return null;
  if (usage.output_tokens === undefined && outputPrice !== 0) return null;
  if ((usage.output_tokens ?? 0) > 0 && outputPrice === undefined) return null;
  return (usage.input_tokens * inputPrice + (usage.output_tokens ?? 0) * (outputPrice ?? 0)) / 1_000_000;
}
