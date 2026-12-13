import { estimateCost } from './accounting.js';
import { postDecisionJson } from './http.js';
import {
  DecisionError, type Answers, type DecisionOptions, type DecisionProvider, type DecisionResult,
  type DecisionState, type DecisionUsage, type ProviderConfig, type Questions,
} from './types.js';

interface ScoringProtocol {
  endpoint(baseUrl: string): string;
  payload(state: DecisionState, questions: Questions): Record<string, unknown>;
  parse(value: unknown, questions: Questions): { answers: Answers; usage: DecisionUsage; model?: string };
}

/** Both first-stage APIs share the same authentication, retry and cost rules. */
export class ScoringProvider implements DecisionProvider {
  private readonly url: string;
  private readonly headers: Headers;

  constructor(
    readonly id: string,
    private readonly config: ProviderConfig,
    private readonly timeoutMs: number,
    private readonly protocol: ScoringProtocol,
  ) {
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw new DecisionError('configuration');
    try {
      this.url = protocol.endpoint(config.base_url);
      this.headers = new Headers(config.headers);
      // Required protocol/auth headers cannot be overridden by configured extras.
      this.headers.set('authorization', 'Bearer ' + config.api_key);
      this.headers.set('content-type', 'application/json');
      this.headers.set('accept', 'application/json');
    } catch { throw new DecisionError('configuration'); }
  }

  async decide(state: DecisionState, questions: Questions, options: DecisionOptions = {}): Promise<DecisionResult> {
    const started = Date.now();
    const body = JSON.stringify({
      ...this.config.body_extra,
      model: this.config.model,
      ...this.protocol.payload(state, questions),
    });
    const raw = await postDecisionJson(this.url, this.headers, body, this.timeoutMs, options);
    const parsed = this.protocol.parse(raw, questions);
    const model = parsed.model ?? this.config.model;
    return {
      answers: parsed.answers, usage: parsed.usage, provider: this.id, model,
      latency_ms: Date.now() - started, cost_usd: estimateCost(this.config, parsed.usage, model),
    };
  }
}
