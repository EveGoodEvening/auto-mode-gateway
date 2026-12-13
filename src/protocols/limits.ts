import type { AdapterOptions } from './types.js';

export const MAX_TOOL_BYTES = 1024 * 1024;
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
// Reasoning is a subset of the aggregate response budget.
export const MAX_REASONING_BYTES = 4 * 1024 * 1024;
export const IDLE_TIMEOUT_MS = 30_000;
export const COMPLETION_TIMEOUT_MS = 60_000;
export const DECISION_TIMEOUT_MS = 60_000;
/** Node timers overflow above this value and would fire immediately. */
const MAX_TIMER_MS = 2_147_483_647;

/** Effective whole-turn decision deadline; invalid overrides fall back to the 60s default. */
export function decisionTimeout(options: Pick<AdapterOptions, 'decisionTimeoutMs'>): number {
  const value = options.decisionTimeoutMs;
  if (value === undefined || !Number.isFinite(value) || value <= 0) return DECISION_TIMEOUT_MS;
  return Math.min(Math.floor(value), MAX_TIMER_MS);
}

/** Per-additional-call extension of the whole-turn deadline; invalid values add nothing. */
export function decisionExtension(options: Pick<AdapterOptions, 'decisionExtensionMs'>): number {
  const value = options.decisionExtensionMs;
  if (value === undefined || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), MAX_TIMER_MS);
}

/**
 * Whole-turn deadline for `calls` tool decisions. Sequential human waits each get
 * their own extension, so a later escalation is not starved by an earlier one.
 */
export function turnDecisionTimeout(options: Pick<AdapterOptions, 'decisionTimeoutMs' | 'decisionExtensionMs'>, calls: number): number {
  const extra = Math.max(0, Math.floor(calls) - 1) * decisionExtension(options);
  return Math.min(decisionTimeout(options) + extra, MAX_TIMER_MS);
}
