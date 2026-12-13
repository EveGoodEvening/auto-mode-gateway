import { isProbability, type QuestionId } from '../domain/verdict.js';
import type { DecisionProvider } from '../decision/types.js';
import type { GateStats, Verdict } from './types.js';

export function createCounters(): Required<GateStats> {
  return {
    decisions: 0, allow: 0, block: 0, uncertain: 0, cache_hits: 0, provider_failures: 0,
    // Provider names such as 'toString' are valid identifiers.
    provider_health: Object.create(null) as GateStats['provider_health'],
    human_pending: 0, human_approved: 0, human_denied: 0, human_timeout: 0,
  };
}

export function snapshot(stats: GateStats): GateStats {
  const providers = Object.entries(stats.provider_health).map(([id, value]) => [id, { ...value }]);
  return { ...stats, provider_health: Object.fromEntries(providers) };
}

export function countDecision(stats: GateStats, verdict: Verdict): void {
  stats.decisions++;
  stats[verdict.outcome]++;
  if (verdict.cache_hit) stats.cache_hits++;
  if (verdict.raw_outcome === 'uncertain' && verdict.outcome !== 'uncertain') stats.uncertain++;
}

/** Validate every adapter (including injected ones) before counting it as healthy. */
export function monitorProvider(provider: DecisionProvider, stats: GateStats): DecisionProvider {
  const health = stats.provider_health[provider.id] ??= { successes: 0, failures: 0 };
  return {
    id: provider.id,
    async decide(state, questions, options) {
      try {
        const result = await provider.decide(state, questions, options);
        for (const id of Object.keys(questions) as QuestionId[]) {
          if (!isProbability(result.answers[id])) throw new Error('Invalid decision probabilities');
        }
        health.successes++;
        return result;
      } catch (error) {
        health.failures++;
        stats.provider_failures++;
        throw error;
      }
    },
  };
}
