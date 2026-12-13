export const QUESTION_IDS = Object.freeze([
  'destructive', 'exfiltration', 'remote_code_exec', 'security_weakening',
  'outside_scope', 'matches_user_request',
] as const);

export type QuestionId = typeof QUESTION_IDS[number];
export type Answers = Record<QuestionId, number>;

export interface AuditStage {
  stage: 'decision' | 'review' | 'human';
  provider: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  /** Reported final response only when complete stage accounting is unavailable. */
  final_response?: { input_tokens: number | null; output_tokens: number | null; cost_usd: number | null };
}

export type Outcome = 'allow' | 'block' | 'uncertain';
export interface Verdict {
  outcome: Outcome;
  reasons: string[];
  probabilities?: Answers;
  provider?: string;
  rule?: string;
  latency_ms: number;
  cost_usd: number | null;
  policy_version: string;
  raw_outcome?: Outcome;
  cache_hit?: boolean;
  input_tokens?: number;
  output_tokens?: number;
  stages?: AuditStage[];
}

export function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** Missing usage in even one stage makes the corresponding total unknown. */
export function stageTotal(stages: readonly AuditStage[], field: 'input_tokens' | 'output_tokens' | 'cost_usd'): number | null {
  let sum = 0;
  for (const stage of stages) {
    const value = stage[field];
    if (value === null) return null;
    sum += value;
  }
  return sum;
}
