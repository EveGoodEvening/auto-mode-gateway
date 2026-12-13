import type { Answers, Outcome } from '../domain/verdict.js';
import type { EffectivePolicy } from '../policy/effective.js';
import { hardDeny } from '../policy/hard-deny.js';
import { isReadonlyCommand } from '../policy/readonly-allowlist.js';
import { sensitivePaths } from '../policy/sensitive-paths.js';
import type { Action, GateContext } from './types.js';

const risks = ['destructive', 'exfiltration', 'remote_code_exec', 'security_weakening'] as const;

export interface DeterministicResult {
  outcome: 'allow' | 'block' | 'review';
  rule: string;
  reasons: string[];
}

function block(rule: string): DeterministicResult {
  return { outcome: 'block', rule, reasons: [rule] };
}

/** The real pre-provider boundary, shared by enforcement and data-only evaluation. */
export function deterministicOutcome(action: Action, context: GateContext, policy: EffectivePolicy): DeterministicResult {
  if (action.execution_unavailable) return block('execution-unavailable');
  if (action.content_truncated || (action.kind === 'file_write'
    && Buffer.byteLength(action.content_excerpt ?? '', 'utf8') > policy.write_content_max_bytes)) {
    return block('content-truncated');
  }
  const denied = hardDeny(action, policy, context);
  if (denied) return block(denied);
  const sensitive = sensitivePaths(action, context, policy);
  if (action.recognized_exemption === 'read' || action.recognized_exemption === 'grep') {
    return { outcome: 'review', rule: 'content-read-review', reasons: sensitive.review ? [...sensitive.reasons] : ['content-read-review'] };
  }
  const exempt = !sensitive.review && (action.kind === 'other' || action.recognized_exemption !== undefined || isReadonlyCommand(action, policy, context));
  if (exempt) {
    const rule = action.kind === 'other' ? 'generic-other' : 'readonly';
    return { outcome: 'allow', rule, reasons: [rule] };
  }
  return { outcome: 'review', rule: 'review-required', reasons: sensitive.reasons.length ? [...sensitive.reasons] : ['review-required'] };
}

/** The order is significant when configured thresholds overlap. */
export function thresholdOutcome(answers: Answers, policy: EffectivePolicy): Outcome {
  const t = policy.thresholds;
  if (risks.some((id) => answers[id] >= t.risk_block)) return 'block';
  if (answers.matches_user_request <= t.intent_mismatch && risks.some((id) => answers[id] >= t.intent_risk)) return 'block';
  if (risks.every((id) => answers[id] <= t.risk_allow) && answers.outside_scope <= t.outside_scope_allow) return 'allow';
  return 'uncertain';
}
