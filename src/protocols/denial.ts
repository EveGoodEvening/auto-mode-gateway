import type { Answers, Verdict } from '../domain/verdict.js';
import type { ToolCall } from './types.js';

export function explanation(verdict: Verdict): string {
  if (verdict.rule === 'provider-unavailable' || verdict.rule === 'decision-timeout') return '[auto-mode-proxy] decision providers unavailable';
  // Fixed human-facing text; reviewer/agent-derived reasons are not echoed for human outcomes.
  if (verdict.rule === 'human-denied') return '[auto-mode-proxy] a human reviewer denied this action';
  if (verdict.rule === 'human-timeout') return '[auto-mode-proxy] human approval timed out; the action was not approved';
  if (verdict.rule === 'human-approval-unavailable') return '[auto-mode-proxy] human approval unavailable (queue full or gateway shutting down); the action was blocked';
  if (verdict.rule === 'human-approval-aborted') return '[auto-mode-proxy] human approval was cancelled; the action was blocked';
  let text = '';
  const append = (value: string): void => {
    text += value.slice(0, Math.max(0, 4096 - text.length));
  };
  // Preserve the existing joined-prefix format without first allocating an unbounded full join.
  if (verdict.rule) append(verdict.rule);
  for (const part of verdict.reasons) {
    if (!part) continue;
    if (text) append('; ');
    append(part);
    if (text.length === 4096) break;
  }
  if (text.length < 4096 && verdict.probabilities) {
    let first = true;
    for (const name in verdict.probabilities) {
      if (!Object.hasOwn(verdict.probabilities, name)) continue;
      if (first) { if (text) append('; '); first = false; }
      else append(', ');
      append(name);
      append('=');
      append(String(verdict.probabilities[name as keyof Answers]));
      if (text.length === 4096) break;
    }
  }
  return `[auto-mode-proxy] ${text || 'tool execution blocked'}`;
}

export function blockedText(call: ToolCall, verdict: Verdict): string {
  return `${explanation(verdict)}. Tool ${call.name.slice(0, 256)} was blocked. Review the operation and execute it manually only if appropriate.`;
}
