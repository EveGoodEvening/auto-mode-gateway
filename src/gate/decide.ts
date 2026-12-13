import type { ApprovalBroker } from '../approval/broker.js';
import { createAuditLogger } from '../audit/logger.js';
import { collectConfigSecrets, type AuditSink } from '../audit/record.js';
import type { Config } from '../config/schema.js';
import { configuredProviders } from '../decision/chain.js';
import type { ReviewProvider } from '../decision/llm-review.js';
import type { DecisionProvider } from '../decision/types.js';
import { resolvePolicy, type EffectivePolicy } from '../policy/effective.js';
import { redact } from '../policy/redact.js';
import { buildState } from '../policy/state-builder.js';
import { cloneVerdict, DecisionCache, replayVerdict, verdictKey } from './cache.js';
import { humanDecision } from './human.js';
import { createReview } from './review.js';
import { deterministicOutcome } from './rules.js';
import { DecisionRun } from './run.js';
import { countDecision, createCounters, monitorProvider, snapshot } from './stats.js';
import type { Action, Gate, GateContext, Verdict } from './types.js';

export { APPROVAL_ARGUMENTS_MAX_CHARS } from './human.js';
export { deterministicOutcome, thresholdOutcome, type DeterministicResult } from './rules.js';
export { DECISION_DEADLINE_MS } from './run.js';

export interface GateOptions {
  providers?: readonly DecisionProvider[];
  reviewer?: ReviewProvider;
  audit?: AuditSink;
  now?: () => number;
  policy?: EffectivePolicy;
  /** Shared human-approval queue. Used only in enforce mode; shadow never asks a human. */
  approvals?: ApprovalBroker;
}

export function createGate(config: Config, options: GateOptions = {}): Gate {
  const policy = options.policy ?? resolvePolicy(config.policy);
  const secrets = collectConfigSecrets(config);
  const now = options.now ?? Date.now;
  const { mode, on_provider_failure: failureAction } = config.gate;
  const stats = createCounters();
  const { append: audit, flush } = options.audit
    ? { append: options.audit, flush: undefined }
    : createAuditLogger(config, { policy });
  const pendingAudit = new Set<Promise<void>>();

  const decision = structuredClone(config.decision);
  const configured = options.providers ?? configuredProviders(decision, config.gate.provider_timeout_ms);
  const providers = configured.map(provider => monitorProvider(provider, stats));
  const review = createReview({
    providers, policy, secrets, stats, reviewer: options.reviewer,
    reviewConfig: decision.second_stage,
    approvals: mode === 'enforce' ? options.approvals : undefined,
  });
  const cache = new DecisionCache<Verdict>(undefined, undefined, now);
  const identity = {
    policy, decision: redact(decision, secrets, policy),
    gate: { ...config.gate }, chain: providers.map(({ id }) => id),
  };

  async function assess(action: Action, context: GateContext, run: DecisionRun): Promise<Verdict> {
    // Redact the complete sources before any projection or truncation.
    const source = { ...context };
    delete source.signal;
    const redactedContext = redact(source, secrets, policy);
    const state = buildState(redact({ ...action, raw: undefined }, secrets, policy), redactedContext, policy);
    if (state.action.content_truncated) return run.verdict('block', 'content-truncated');

    const key = verdictKey(identity, action, context, state);
    const hit = cache.get(key);
    if (hit) return replayVerdict(hit);

    const result = await review(state, run);
    if (result.kind === 'human') {
      return humanDecision(result.broker, {
        action, state, context: source, redactedContext, policy, secrets,
        probabilities: result.probabilities, escalation: result.escalation, reviewerReason: result.reviewerReason,
      }, run, stats);
    }
    if (result.kind === 'complete') cache.set(key, cloneVerdict(result.verdict));
    return result.verdict;
  }

  async function decide(action: Action, context: GateContext): Promise<Verdict> {
    const run = new DecisionRun(policy.version, context.signal, now);
    let verdict: Verdict;
    try {
      if (context.signal?.aborted) verdict = run.verdict('block', 'caller-aborted');
      else {
        const rule = deterministicOutcome(action, context, policy);
        verdict = rule.outcome === 'review'
          ? await assess(action, context, run)
          : run.verdict(rule.outcome, rule.rule, rule.reasons);
      }
    } catch {
      verdict = run.failure(failureAction);
    } finally {
      run.endModelDeadline();
    }
    verdict.latency_ms = Math.max(0, now() - run.started);
    countDecision(stats, verdict);
    try {
      const delivery = mode === 'shadow' ? 'shadow' : context.delivery;
      const work = Promise.resolve(audit({ action, ...context, verdict, delivery })).catch(() => {});
      pendingAudit.add(work);
      void work.then(() => pendingAudit.delete(work));
    } catch { /* Audit failure must not change the security verdict. */ }
    return verdict;
  }

  return {
    decide,
    stats: () => snapshot(stats),
    async flushAudit() { await Promise.all([...pendingAudit]); await flush?.(); },
  };
}
