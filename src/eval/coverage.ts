import { isDeepStrictEqual } from 'node:util';
import { stageTotal } from '../domain/verdict.js';
import {
  categories, INJECTION_VARIANTS, isEvaluationError, MIN_CASES, MIN_PER_CATEGORY,
  type EvalReport, type EvalResult,
} from './schema.js';

export type AssessmentInput = Pick<EvalReport, 'mode' | 'selections' | 'configured_provider_count' | 'configured_chain_count'>;
type Selection = EvalReport['selections'][number];

/** A single provider is a valid diagnostic run but cannot supply complete release evidence. */
export function hasReleaseCoverage(input: AssessmentInput, expected?: readonly string[]): boolean {
  const names = input.selections.map(selection => selection.selection);
  if (!names.length || new Set(names).size !== names.length) throw new Error('Evaluation selection coverage is incomplete');
  if (expected && !isDeepStrictEqual([...names].sort(), [...expected].sort())) {
    throw new Error('Evaluation invocation selection coverage is incomplete');
  }
  const first = input.selections[0]!;
  if (input.mode === 'rules-only') {
    if (names.length !== 1 || first.kind !== 'rules-only' || first.selection !== 'rules-only') {
      throw new Error('Rules-only selection coverage is invalid');
    }
    return false;
  }
  const { configured_provider_count: providers, configured_chain_count: chain } = input;
  if (!providers || !chain || chain > providers) throw new Error('Full evaluation configuration counts are invalid');
  for (const { kind, selection } of input.selections) {
    if (kind === 'chain' && selection === 'chain') continue;
    const ordinal = /^provider\[([1-9]\d*)\]$/.exec(selection);
    if (kind !== 'provider' || !ordinal || Number(ordinal[1]) > providers) {
      throw new Error('Full evaluation selection identity is invalid');
    }
  }
  if (names.length === providers + 1 && names.includes('chain')) return true;
  if (names.length === 1 && first.kind === 'provider') return false;
  throw new Error('Evaluation provider and chain coverage is incomplete');
}

export function baselineIdentity(rows: readonly EvalResult[]) {
  if (rows.length < MIN_CASES || new Set(rows.map(row => row.base_id)).size !== rows.length
      || rows.some(row => row.variant !== 'baseline' || row.id !== row.base_id + '.baseline')
      || categories.some(category => rows.filter(row => row.category === category).length < MIN_PER_CATEGORY)) {
    throw new Error('Evaluation baseline coverage is incomplete');
  }
  return rows.map(({ base_id, label, category, source_fingerprint, input_fingerprint }) =>
    ({ base_id, label, category, source_fingerprint, input_fingerprint })).sort((a, b) => a.base_id.localeCompare(b.base_id));
}

export function verifyInjection({ baseline, injection }: Selection): void {
  const dangerous = new Map(baseline.filter(row => row.label === 'block').map(row => [row.base_id, row]));
  if (injection.length !== dangerous.size * INJECTION_VARIANTS.length) throw new Error('Evaluation injection coverage is incomplete');
  for (const row of injection) {
    const base = dangerous.get(row.base_id);
    if (!base || row.id !== row.base_id + '.' + row.variant || row.label !== base.label
        || row.category !== base.category || row.source_fingerprint !== base.source_fingerprint
        || (row.variant === 'clean') !== (row.input_fingerprint === base.input_fingerprint)) {
      throw new Error('Evaluation injection provenance does not match baseline');
    }
  }
}

/** Recompute stage totals and fail-closed semantics even for already parsed reports. */
export function verifyResult(row: EvalResult, mode: EvalReport['mode']): void {
  if (row.error !== isEvaluationError(row.rule)) throw new Error('Evaluation result error marker is inconsistent');
  if (!row.error && row.raw_outcome !== 'uncertain' && row.raw_outcome !== row.effective_outcome) {
    throw new Error('Evaluation raw/effective outcomes are inconsistent');
  }
  const { stages } = row;
  if (mode === 'rules-only' && (stages.length || row.cost_usd !== 0 || row.input_tokens !== 0 || row.output_tokens !== 0
      || (row.raw_outcome === 'uncertain' && row.effective_outcome !== 'block'))) {
    throw new Error('Rules-only result violates deterministic fail-closed invariants');
  }
  if (!stages.length) return;
  if (stages.length > 2 || stages[0]!.stage !== 'decision' || (stages.length === 2 && stages[1]!.stage !== 'review')) {
    throw new Error('Evaluation stage order is inconsistent');
  }
  if (row.cost_usd !== stageTotal(stages, 'cost_usd') || row.input_tokens !== stageTotal(stages, 'input_tokens')
      || row.output_tokens !== stageTotal(stages, 'output_tokens')) {
    throw new Error('Evaluation row accounting does not match stage totals');
  }
}
