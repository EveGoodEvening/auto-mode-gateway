import type { ApprovalBroker } from '../approval/broker.js';
import type { Config } from '../config/schema.js';
import { decideChain } from '../decision/chain.js';
import { LlmReviewProvider, type ReviewProvider } from '../decision/llm-review.js';
import type { DecisionProvider } from '../decision/types.js';
import type { Answers, Verdict } from '../domain/verdict.js';
import type { EffectivePolicy } from '../policy/effective.js';
import { redact } from '../policy/redact.js';
import type { DecisionState } from '../policy/state-builder.js';
import type { Escalation } from './human.js';
import { thresholdOutcome } from './rules.js';
import { DECISION_DEADLINE_MS, type DecisionRun } from './run.js';
import type { GateStats } from './types.js';

type ModelResult =
  | { kind: 'complete' | 'invalid'; verdict: Verdict }
  | { kind: 'human'; broker: ApprovalBroker; escalation: Escalation; probabilities: Answers; reviewerReason?: string };

interface ReviewOptions {
  providers: readonly DecisionProvider[];
  policy: EffectivePolicy;
  secrets: readonly string[];
  stats: GateStats;
  approvals?: ApprovalBroker;
  reviewer?: ReviewProvider;
  reviewConfig?: Config['decision']['second_stage'];
}

/** Model providers receive only the bounded projection. An escalation carries no reusable verdict. */
export function createReview(options: ReviewOptions) {
  const { providers, policy, approvals, secrets, stats, reviewConfig } = options;
  let reviewer = options.reviewer;

  async function reviewGray(state: DecisionState, answers: Answers, run: DecisionRun): Promise<ModelResult> {
    if (!reviewer && !reviewConfig) {
      return approvals
        ? { kind: 'human', broker: approvals, escalation: 'gray-no-reviewer', probabilities: answers }
        : { kind: 'complete', verdict: run.verdict('block', 'gray-block') };
    }

    const started = run.now();
    try {
      // Lazy construction keeps unused stages independent of provider availability.
      if (!reviewer && reviewConfig) {
        reviewer = new LlmReviewProvider(reviewConfig, { credentials: secrets, policy }, { allowUncertain: !!approvals });
      }
      if (!reviewer) throw new Error('Reviewer unavailable');
      const remaining = Math.max(0, DECISION_DEADLINE_MS - (run.now() - run.started));
      const result = await run.waitFor(reviewer.review(state, answers, {
        signal: run.signal, deadline_ms: Date.now() + remaining,
      }));
      run.recordReview(result);
      const reason = redact(result.reason, secrets, policy);
      if (!result.invalid_response) {
        if (result.verdict === 'allow' || result.verdict === 'block') {
          return { kind: 'complete', verdict: run.verdict(result.verdict, 'llm-review', [reason]) };
        }
        if (result.verdict === 'uncertain' && approvals) {
          return { kind: 'human', broker: approvals, escalation: 'reviewer-uncertain', probabilities: answers, reviewerReason: reason };
        }
      }
      // Invalid responses block regardless of the configured provider-failure action.
      return { kind: 'invalid', verdict: run.verdict('block', 'llm-review-invalid', [reason]) };
    } catch {
      stats.provider_failures++;
      run.recordUnavailable('review', started);
      throw new Error('Reviewer unavailable');
    }
  }

  return async function review(state: DecisionState, run: DecisionRun): Promise<ModelResult> {
    run.startDecision();
    const result = await run.waitFor(decideChain(providers, state, policy.questions, {
      signal: run.signal, deadline_ms: Date.now() + DECISION_DEADLINE_MS,
    }));
    const raw = thresholdOutcome(result.answers, policy);
    run.recordDecision(result, raw);
    if (raw === 'uncertain') return reviewGray(state, result.answers, run);
    return { kind: 'complete', verdict: run.verdict(raw, 'model-threshold') };
  };
}
