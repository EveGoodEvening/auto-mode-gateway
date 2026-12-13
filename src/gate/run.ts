import { DECISION_BUDGET_MS } from '../decision/http.js';
import type { ReviewResult } from '../decision/llm-review.js';
import type { DecisionResult } from '../decision/types.js';
import { stageTotal, type AuditStage, type Outcome, type Verdict } from '../domain/verdict.js';

export const DECISION_DEADLINE_MS = DECISION_BUDGET_MS;

/** One call owns its model deadline and evidence, including partially failed attempts. */
export class DecisionRun {
  readonly started: number;
  readonly signal: AbortSignal;
  private readonly timer: NodeJS.Timeout;
  private readonly stages: AuditStage[] = [];
  private readonly deadline = new AbortController();
  private scores?: Pick<Verdict, 'raw_outcome' | 'probabilities' | 'provider'>;
  private decisionStarted?: number;

  constructor(
    private readonly version: string,
    private readonly caller: AbortSignal | undefined,
    readonly now: () => number,
  ) {
    this.started = now();
    this.signal = caller ? AbortSignal.any([caller, this.deadline.signal]) : this.deadline.signal;
    this.timer = setTimeout(() => this.deadline.abort(new Error('Decision deadline exceeded')), DECISION_DEADLINE_MS);
    this.timer.unref?.();
  }

  /** Human waits have their own timeout. Caller cancellation remains active. */
  endModelDeadline(): void {
    clearTimeout(this.timer);
  }

  startDecision(): void {
    this.decisionStarted = this.now();
  }

  /** Injected providers and reviewers may ignore cancellation or reject late. */
  async waitFor<T>(work: Promise<T>): Promise<T> {
    const aborted = Promise.withResolvers<never>();
    const cancel = () => aborted.reject(new Error('Decision aborted'));
    if (this.signal.aborted) cancel();
    else this.signal.addEventListener('abort', cancel, { once: true });
    try {
      const result = await Promise.race([work, aborted.promise]);
      this.signal.throwIfAborted();
      return result;
    } finally {
      this.signal.removeEventListener('abort', cancel);
    }
  }

  recordDecision(result: DecisionResult, outcome: Outcome): void {
    this.scores = { raw_outcome: outcome, probabilities: { ...result.answers }, provider: result.provider };
    const reported = {
      cost_usd: result.cost_usd,
      input_tokens: result.usage.input_tokens ?? null,
      output_tokens: result.usage.output_tokens ?? null,
    };
    this.stages.push({
      stage: 'decision', provider: result.provider, latency_ms: result.latency_ms,
      ...(result.accounting_complete === false
        ? { cost_usd: null, input_tokens: null, output_tokens: null, final_response: reported }
        : reported),
    });
  }

  recordReview(review: ReviewResult): void {
    this.stages.push({
      stage: 'review', provider: review.provider, latency_ms: review.latency_ms,
      cost_usd: review.cost_usd, input_tokens: review.usage.input_tokens ?? null,
      output_tokens: review.usage.output_tokens ?? null,
      ...(review.final_response ? { final_response: { ...review.final_response } } : {}),
    });
  }

  recordUnavailable(stage: 'decision' | 'review', started: number): void {
    this.stages.push({
      stage, provider: stage === 'decision' ? null : 'second_stage',
      latency_ms: Math.max(0, this.now() - started), cost_usd: null, input_tokens: null, output_tokens: null,
    });
  }

  recordHuman(started: number): void {
    this.stages.push({
      stage: 'human', provider: 'human', latency_ms: Math.max(0, this.now() - started),
      cost_usd: 0, input_tokens: 0, output_tokens: 0,
    });
  }

  verdict(outcome: Outcome, rule: string, reasons = [rule]): Verdict {
    const base = { outcome, reasons, rule, latency_ms: 0, cost_usd: 0, policy_version: this.version };
    if (!this.stages.length) return base;
    const input = stageTotal(this.stages, 'input_tokens');
    const output = stageTotal(this.stages, 'output_tokens');
    return {
      ...base, ...this.scores, stages: this.stages, cost_usd: stageTotal(this.stages, 'cost_usd'),
      ...(input === null ? {} : { input_tokens: input }),
      ...(output === null ? {} : { output_tokens: output }),
    };
  }

  failure(fallback: 'allow' | 'block'): Verdict {
    if (this.decisionStarted !== undefined && !this.stages.length) {
      this.recordUnavailable('decision', this.decisionStarted);
    }
    const rule = this.caller?.aborted ? 'caller-aborted'
      : this.deadline.signal.aborted ? 'decision-timeout' : 'provider-unavailable';
    return {
      outcome: this.caller?.aborted ? 'block' : fallback, rule, reasons: [rule],
      latency_ms: 0, cost_usd: null, policy_version: this.version, ...this.scores, stages: this.stages,
    };
  }
}
