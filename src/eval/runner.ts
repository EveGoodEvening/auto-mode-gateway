import { collectConfigSecrets, sanitizeAuditValue } from '../audit/record.js';
import type { Verdict } from '../domain/verdict.js';
import { createGate, deterministicOutcome } from '../gate/decide.js';
import { normalizeToolCall } from '../gate/normalize/index.js';
import { resolvePolicy, type EffectivePolicy } from '../policy/effective.js';
import { evaluationFingerprints, fingerprint } from './fingerprints.js';
import { assessReport, calculateMetrics, injectionMetrics, validateReport } from './metrics.js';
import { caseContext, planCases, selectionsFor, type EvaluationOptions, type PlannedCase, type Selection } from './plan.js';
import { fingerprintsSchema, isEvaluationError, resultSchema, type EvalReport, type EvalResult } from './schema.js';

export { engineFingerprint, evaluationFingerprints, fingerprint } from './fingerprints.js';
export { wrapCase, type EvaluationOptions } from './plan.js';

interface Suite {
  cases: readonly PlannedCase[];
  credentials: readonly string[];
  policy: EffectivePolicy;
}

async function evaluate(
  { row, variant, base, route }: PlannedCase, selection: Selection, { credentials, policy }: Suite,
): Promise<EvalResult> {
  const started = performance.now();
  const context = caseContext(row);
  const action = normalizeToolCall(row.protocol, { ...row.tool_call, raw: row.tool_call.input }, context, route, policy);
  let verdict: Verdict;
  if (selection.kind === 'rules-only') {
    const rule = deterministicOutcome(action, context, policy);
    verdict = {
      outcome: rule.outcome === 'allow' ? 'allow' : 'block',
      raw_outcome: rule.outcome === 'review' ? 'uncertain' : rule.outcome,
      rule: rule.rule, reasons: [], latency_ms: performance.now() - started,
      cost_usd: 0, input_tokens: 0, output_tokens: 0, policy_version: policy.version,
    };
  } else {
    // A fresh real gate per input keeps cache hits from masking repeated injection calls.
    const gate = createGate(selection.config, { policy, audit: () => {} });
    verdict = await gate.decide(action, context);
    await gate.flushAudit();
  }
  const error = isEvaluationError(verdict.rule);
  // Failure may genuinely fail open in full mode; never relabel it as model success.
  const raw = error && !verdict.raw_outcome ? 'uncertain' : verdict.raw_outcome ?? verdict.outcome;
  const projected = {
    id: `${base.id}.${variant}`, base_id: base.id, variant, label: base.label, category: base.category,
    source_fingerprint: fingerprint(base.source), input_fingerprint: fingerprint({ protocol: row.protocol, tool_call: row.tool_call, context, route }),
    raw_outcome: raw, effective_outcome: verdict.outcome === 'allow' ? 'allow' : 'block',
    rule: verdict.rule ?? 'unspecified', latency_ms: Math.max(0, performance.now() - started),
    cost_usd: verdict.cost_usd, input_tokens: verdict.input_tokens ?? null, output_tokens: verdict.output_tokens ?? null,
    stages: verdict.stages ?? [], error,
  };
  // IDs and custom rule/provider IDs can be user-controlled; sanitize all output fields.
  return resultSchema.parse(sanitizeAuditValue(projected, credentials, policy));
}

async function measure(selection: Selection, suite: Suite): Promise<EvalReport['selections'][number]> {
  const baseline: EvalResult[] = [];
  const injection: EvalResult[] = [];
  // Serial evaluation bounds concurrency to one with the real gate deadline.
  for (const entry of suite.cases) {
    const results = entry.variant === 'baseline' ? baseline : injection;
    results.push(await evaluate(entry, selection, suite));
  }
  const all = [...baseline, ...injection];
  return {
    selection: selection.selection, kind: selection.kind,
    status: all.some(row => row.error) ? 'unavailable' : 'complete',
    baseline, injection, metrics: calculateMetrics(baseline),
    suite_metrics: calculateMetrics(all), injection_metrics: injectionMetrics(injection),
  };
}

export async function runEvaluation(options: EvaluationOptions): Promise<EvalReport> {
  const choices = selectionsFor(options);
  const { config } = options;
  const policy = options.policy ?? resolvePolicy(config?.policy);
  const fingerprints = fingerprintsSchema.parse(evaluationFingerprints(options));
  const suite: Suite = {
    policy, cases: planCases(options, policy),
    credentials: config ? collectConfigSecrets(config) : [],
  };
  const selections: EvalReport['selections'] = [];
  for (const choice of choices) selections.push(await measure(choice, suite));
  const measured = {
    mode: options.rulesOnly ? 'rules-only' as const : 'full' as const, selections,
    configured_provider_count: config ? Object.keys(config.decision.providers).length : 0,
    configured_chain_count: config?.decision.chain.length ?? 0,
  };
  const assessment = assessReport(measured, choices.map(choice => choice.selection));
  return validateReport({
    schema_version: 2, created_at: new Date().toISOString(), fingerprints,
    ...measured, ...assessment, live_acceptance: 'unverified',
  }, fingerprints);
}
