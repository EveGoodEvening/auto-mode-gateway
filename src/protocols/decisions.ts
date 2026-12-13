import type { Verdict } from '../domain/verdict.js';
import { ResponseError } from './errors.js';
import { turnDecisionTimeout } from './limits.js';
import type { AdapterOptions, RequestContext, ToolCall } from './types.js';

/** Races are always cleaned up, including disconnects while an upstream read is pending. */
export async function bounded<T>(work: Promise<T>, milliseconds: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted || milliseconds <= 0) {
    void work.catch(() => undefined);
    throw signal.aborted ? signal.reason ?? new ResponseError('Response cancelled') : new ResponseError('Response deadline exceeded');
  }
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new ResponseError('Response deadline exceeded')), Math.max(0, milliseconds));
  const abort = () => deadline.reject(signal.reason ?? new ResponseError('Response cancelled'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([work, deadline.promise]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

/**
 * Recheck cancellation inside the queued work. The caller can disconnect
 * between scheduling the promise and entering a potentially billed callback.
 */
export function decideCall(
  call: ToolCall, context: RequestContext, options: AdapterOptions, signal: AbortSignal, remainingMs: number,
): Promise<Verdict> {
  const work = Promise.resolve().then(() => {
    signal.throwIfAborted();
    if (remainingMs <= 0) throw new ResponseError('Response deadline exceeded');
    return options.onToolCall(call, context, signal);
  });
  return bounded(work, remainingMs, signal);
}

export async function decide(calls: readonly ToolCall[], context: RequestContext, options: AdapterOptions): Promise<Map<string, Verdict>> {
  const results = new Map<string, Verdict>();
  if (!calls.length) return results;
  const deadline = new AbortController();
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  const timeout = turnDecisionTimeout(options, calls.length);
  const timer = setTimeout(() => deadline.abort(new ResponseError('Decision deadline exceeded')), timeout);
  try {
    // Sequential work bounds in-flight providers and shares a single whole-turn deadline
    // that grows by one human budget per additional call.
    for (const call of calls) {
      results.set(call.id, await decideCall(call, context, options, signal, timeout));
    }
    return results;
  } finally {
    clearTimeout(timer);
  }
}

export function unique(calls: readonly ToolCall[]): void {
  const ids = new Set<string>();
  for (const call of calls) {
    if (ids.has(call.id)) throw new ResponseError('Duplicate tool ID');
    ids.add(call.id);
  }
}
