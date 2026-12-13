import { parse as parsePartial } from 'partial-json';
import type { Verdict } from '../../domain/verdict.js';
import { explanation } from '../denial.js';
import { AnthropicResponseError } from '../errors.js';
import { MAX_TOOL_BYTES } from '../limits.js';
import { record } from '../../domain/record.js';
import type { ToolCall } from '../types.js';

export { record } from '../../domain/record.js';
export { bounded, decide, unique } from '../decisions.js';
export { blockedText } from '../denial.js';
export { shadowStream } from '../shadow.js';
export { explanation } from '../denial.js';
export { AnthropicResponseError } from '../errors.js';
export * from '../limits.js';
export { encodeEvent } from '../sse.js';

export function parseToolInput(json: string): unknown {
  try {
    const input: unknown = JSON.parse(json);
    if (!record(input)) throw new Error('Tool input must be an object');
    return input;
  } catch {
    let diagnostic: unknown;
    try { diagnostic = parsePartial(json); } catch { /* Diagnostics never authorize execution. */ }
    throw new AnthropicResponseError('Unparseable tool input', 'unparseable', diagnostic);
  }
}

/** Validates a tool block and returns its serialized input size for retention accounting. */
export function validateToolBlock(block: Record<string, unknown>): number {
  if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name) {
    throw new AnthropicResponseError('Invalid tool identity');
  }
  if (!record(block.input)) throw new AnthropicResponseError('Unparseable tool input', 'unparseable');
  const bytes = new TextEncoder().encode(JSON.stringify(block.input)).byteLength;
  if (bytes > MAX_TOOL_BYTES) throw new AnthropicResponseError('Tool input exceeds 1 MiB');
  return bytes;
}

export function toolCall(block: Record<string, unknown>): ToolCall {
  validateToolBlock(block);
  return { id: block.id as string, name: block.name as string, input: block.input, raw: block };
}

/** One authoritative schema for native streaming and nonstreaming results. */
export function safeguardResults(calls: readonly ToolCall[], decisions: ReadonlyMap<string, Verdict>): unknown[] {
  const toolUses: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const call of calls) {
    const verdict = decisions.get(call.id)!;
    toolUses[call.id] = verdict.outcome === 'allow' ? { type: 'evaluated', outcome: 'not_flagged' }
      : { type: 'evaluated', outcome: 'flagged', explanation: explanation(verdict) };
  }
  return [{ type: 'dangerous_tool_use', status: { type: 'available', tool_uses: toolUses } }];
}
