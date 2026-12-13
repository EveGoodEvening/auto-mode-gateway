import type { ApprovalBroker, ApprovalResult, ApprovalSubject } from '../approval/broker.js';
import { record } from '../domain/record.js';
import type { Answers, Verdict } from '../domain/verdict.js';
import type { EffectivePolicy } from '../policy/effective.js';
import { redact, redactText } from '../policy/redact.js';
import { buildState, type DecisionState } from '../policy/state-builder.js';
import type { DecisionRun } from './run.js';
import type { Action, GateContext, GateStats } from './types.js';

interface HumanInput {
  action: Action;
  state: DecisionState;
  context: Omit<GateContext, 'signal'>;
  redactedContext: Omit<GateContext, 'signal'>;
  policy: EffectivePolicy;
  secrets: readonly string[];
  escalation: Escalation;
  probabilities: Answers;
  reviewerReason?: string;
}

export type Escalation = ApprovalSubject['escalation'];
export const APPROVAL_ARGUMENTS_MAX_CHARS = 8192;

/** The tool's own arguments from the protocol block: Anthropic input, Responses arguments/input, Chat function.arguments. */
function toolArguments(raw: unknown): unknown {
  if (!record(raw)) return undefined;
  const block = raw;
  const fn = block.function;
  const value = Object.hasOwn(block, 'input') ? block.input : Object.hasOwn(block, 'arguments') ? block.arguments
    : record(fn) ? fn.arguments : undefined;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return value; }
}

/**
 * Display-only rendering of MCP arguments, which decision state does not carry. Redaction
 * runs on the complete value (sensitive keys and literals) before the display bound, so a
 * pretruncated excerpt never retains a partial credential. Never enters model state or cache keys.
 */
function approvalArguments(action: Action, secrets: readonly string[], policy: EffectivePolicy): Pick<ApprovalSubject, 'arguments' | 'arguments_truncated' | 'redacted'> {
  if (action.kind !== 'mcp') return {};
  const value = toolArguments(action.raw);
  if (value === undefined) return {};
  let text: string;
  let original: string;
  try {
    original = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
    text = typeof value === 'string' ? value : JSON.stringify(redact(value, secrets, policy), null, 2) ?? '';
  } catch { return {}; }
  text = redactText(text, secrets, policy);
  const redacted = text !== original ? { redacted: true as const } : {};
  return text.length > APPROVAL_ARGUMENTS_MAX_CHARS
    ? { arguments: text.slice(0, APPROVAL_ARGUMENTS_MAX_CHARS), arguments_truncated: true, ...redacted } : { arguments: text, ...redacted };
}

/**
 * Whether redaction changed anything the approver sees that also determines execution. A
 * policy replacement need not look like `[REDACTED:…]`, so compare against an unredacted
 * projection rather than searching for markers. The plain projection is compared in memory only.
 */
function displayRedacted(action: Action, state: DecisionState, context: Omit<GateContext, 'signal'>, redactedContext: Omit<GateContext, 'signal'>, policy: EffectivePolicy): boolean {
  // buildState applies policy patterns itself; disable them for the plain comparison only.
  const plain = buildState({ ...action, raw: undefined }, context, { ...policy, redaction_patterns: [], redaction_sensitive_keys: /(?!)/ });
  const shown = (value: DecisionState) => JSON.stringify([value.action.command, value.action.url, value.action.path, value.action.workdir, value.action.content_excerpt, value.user_request]);
  return shown(plain) !== shown(state) || context.session_id !== redactedContext.session_id || context.route !== redactedContext.route;
}

/** Only redacted, bounded data reaches a human: decision state plus display-only MCP arguments. */
function approvalSubject(input: HumanInput): ApprovalSubject {
  const { action, state, context, redactedContext, policy, secrets, escalation, probabilities, reviewerReason } = input;
  const redactedDisplay = displayRedacted(action, state, context, redactedContext, policy);
  const subject: ApprovalSubject = { tool: state.action.tool, kind: action.kind, paths: [...(state.action.path ?? [])], escalation, probabilities: { ...probabilities },
    ...approvalArguments(action, secrets, policy) };
  if (state.action.command !== undefined) subject.text = state.action.command;
  if (state.action.url !== undefined) subject.url = state.action.url;
  if (state.action.workdir !== undefined) subject.workdir = state.action.workdir;
  if (state.action.content_excerpt !== undefined) subject.content_excerpt = state.action.content_excerpt;
  if (state.user_request) subject.user_request = state.user_request;
  if (redactedContext.route !== undefined) subject.route = redactedContext.route;
  if (redactedContext.protocol !== undefined) subject.protocol = redactedContext.protocol;
  if (redactedContext.session_id !== undefined) subject.session_id = redactedContext.session_id;
  if (reviewerReason !== undefined) subject.reviewer_reason = reviewerReason;
  if (redactedDisplay) subject.redacted = true;
  return subject;
}

function humanRule(result: ApprovalResult, callerAborted: boolean): { outcome: 'allow' | 'block'; rule: string } {
  switch (result.status) {
    case 'decided': return result.decision === 'allow' ? { outcome: 'allow', rule: 'human-approved' } : { outcome: 'block', rule: 'human-denied' };
    case 'timeout': return { outcome: 'block', rule: 'human-timeout' };
    case 'aborted': return { outcome: 'block', rule: callerAborted ? 'caller-aborted' : 'human-approval-aborted' };
    default: return { outcome: 'block', rule: 'human-approval-unavailable' };
  }
}

export async function humanDecision(
  broker: ApprovalBroker, input: HumanInput, run: DecisionRun, stats: Required<GateStats>,
): Promise<Verdict> {
  run.endModelDeadline();
  const subject = approvalSubject(input);
  const started = run.now();
  stats.human_pending++;
  let human: ApprovalResult;
  try { human = await broker.request(subject, run.signal); }
  catch { human = { status: 'rejected' }; }
  finally { stats.human_pending--; }
  run.recordHuman(started);

  const { outcome, rule } = humanRule(human, run.signal.aborted);
  if (rule === 'human-approved') stats.human_approved++;
  else if (rule === 'human-denied') stats.human_denied++;
  else if (rule === 'human-timeout') stats.human_timeout++;
  const reasons = [rule, input.escalation];
  if (input.reviewerReason !== undefined) reasons.push(input.reviewerReason);
  return run.verdict(outcome, rule, reasons);
}
