import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { unique, decide } from '../decisions.js';
import { blockedText } from '../denial.js';
import { AnthropicResponseError } from '../errors.js';
import { JsonBody } from '../json-body.js';
import { jsonBytes, parsedBound, jsonCharacters, parsedValueBound } from '../json-size.js';
import { MAX_TOOL_BYTES, MAX_REASONING_BYTES } from '../limits.js';
import type { ResponseAccounting, ResponseReservation } from '../response-budget.js';
import { observeJson } from '../shadow.js';
import type { AdapterOptions, RequestContext, ToolCall } from '../types.js';
import { safeguardResults, toolCall } from './safety.js';

export function extractAnthropicToolCalls(value: unknown): ToolCall[] {
  if (!record(value)) return [];
  if (!Array.isArray(value.content)) {
    if (value.type === 'message') throw new AnthropicResponseError('Invalid message content', 'unparseable');
    return [];
  }
  if (value.type !== 'message') {
    if (value.content.some((block: unknown) => record(block) && block.type === 'tool_use')) throw new AnthropicResponseError('Invalid execution message identity');
    return [];
  }
  const calls: ToolCall[] = [];
  for (const block of value.content) {
    if (record(block) && block.type === 'tool_use') calls.push(toolCall(block));
  }
  unique(calls);
  return calls;
}

export { jsonBytes, jsonCharacters, parsedBound } from '../json-size.js';

function reasoning(block: unknown): boolean {
  return record(block) && (block.type === 'thinking' || block.type === 'redacted_thinking' || block.type === 'signature' || 'signature' in block);
}

function decode(body: JsonBody, retained: ResponseReservation) {
  const decoded = body.bytes.byteLength * 2;
  const rawReasoning = body.reasoning;
  retained.resize(decoded, rawReasoning * 2);
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(body.bytes); }
  catch { throw new AnthropicResponseError('Unparseable nonstream response', 'unparseable'); }
  const parsed = parsedBound(source);
  const provisional = rawReasoning ? Math.min(parsed, rawReasoning * 2 + parsed - source.length * 2) : 0;
  retained.resize(decoded + parsed, rawReasoning * 2 + provisional);
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new AnthropicResponseError('Unparseable nonstream response', 'unparseable'); }

  let validation = 0;
  let parsedReasoning = 0;
  if (record(value) && Array.isArray(value.content)) {
    for (const block of value.content) {
      if (reasoning(block)) parsedReasoning += parsedValueBound(block);
      if (record(block) && block.type === 'tool_use') {
        const input = jsonBytes(block.input);
        if (input > MAX_TOOL_BYTES) throw new AnthropicResponseError('Tool input exceeds 1 MiB');
        validation = Math.max(validation, jsonCharacters(block.input) * 2 + input);
      }
    }
    if (rawReasoning * 3 + parsedReasoning > MAX_REASONING_BYTES) throw new AnthropicResponseError('Nonstream reasoning exceeds 4 MiB');
  }
  // Reclassify while the original decoded text is still live.
  retained.resize(decoded + parsed, rawReasoning * 2 + parsedReasoning);
  return { value, parsed, parsedReasoning, validation };
}

function parse(body: JsonBody, retained: ResponseReservation) {
  const { value, parsed, parsedReasoning, validation } = decode(body, retained);
  retained.resize(parsed, parsedReasoning);
  // Validation serializes only one tool input at a time.
  retained.resize(parsed + validation);
  const calls = extractAnthropicToolCalls(value);
  retained.resize(parsed);
  return { value, calls };
}

function rewrite(
  retained: ResponseReservation, { value, calls }: ReturnType<typeof parse>,
  decisions: ReadonlyMap<string, Verdict>, native: boolean,
): boolean {
  if (!record(value)) return false;
  let changed = false;
  if ('safeguard_results' in value) { delete value.safeguard_results; changed = true; }
  if (record(value.delta) && 'safeguard_results' in value.delta) { delete value.delta.safeguard_results; changed = true; }
  if (native) {
    const before = retained.bytes;
    let bound = 2048;
    for (const call of calls) bound += call.id.length * 2 + 2048 + (decisions.get(call.id)?.outcome === 'allow' ? 0 : 32 * 1024);
    retained.resize(before + bound);
    const results = safeguardResults(calls, decisions);
    retained.resize(before + parsedValueBound(results) + 128);
    value.safeguard_results = results;
    return true;
  }
  if (!Array.isArray(value.content)) return changed;
  const callById = new Map(calls.map(call => [call.id, call]));
  let allowed = 0;
  value.content = value.content.map((block: unknown) => {
    if (!record(block) || block.type !== 'tool_use') return block;
    const verdict = decisions.get(block.id as string)!;
    if (verdict.outcome === 'allow') { allowed++; return block; }
    changed = true;
    const before = retained.bytes;
    retained.resize(before + 32 * 1024);
    const replacement = { type: 'text', text: blockedText(callById.get(block.id as string)!, verdict) };
    retained.resize(before + parsedValueBound(replacement));
    return replacement;
  });
  if (calls.length && !allowed) { value.stop_reason = 'end_turn'; changed = true; }
  return changed;
}

function encode(body: JsonBody, retained: ResponseReservation, value: unknown) {
  let reasoningBytes = 0;
  let serializedReasoning = 0;
  if (record(value) && Array.isArray(value.content)) {
    for (const block of value.content) if (reasoning(block)) {
      reasoningBytes += jsonBytes(block);
      serializedReasoning += jsonCharacters(block) * 2;
    }
  }
  if (body.reasoning + retained.reasoning + serializedReasoning + reasoningBytes > MAX_REASONING_BYTES) {
    throw new AnthropicResponseError('Nonstream reasoning exceeds 4 MiB');
  }
  // Raw, parsed, serialized and encoded representations coexist until encoding succeeds.
  const before = retained.bytes;
  const subset = retained.reasoning;
  const size = jsonBytes(value);
  retained.resize(before + jsonCharacters(value) * 2 + size, subset + serializedReasoning + reasoningBytes);
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  retained.resize(before, subset);
  return { bytes, lease: body.reserve(bytes.byteLength, reasoningBytes) };
}

export async function transformAnthropicNonstream(
  response: Response, context: RequestContext, options: AdapterOptions, accounting?: ResponseAccounting,
): Promise<Response> {
  if (!response.body) return response;
  if (options.mode === 'shadow') return observeJson(response, context, options, transformAnthropicNonstream);
  return JsonBody.transform(response.body, 'anthropic', options.signal, accounting, async body => {
    const retained = body.reserve(0);
    const turn = parse(body, retained);
    const native = record(turn.value) && turn.value.type === 'message' && options.delivery === 'native' && context.safeguards !== undefined;
    const decisions = await decide(turn.calls, context, options);
    const changed = rewrite(retained, turn, decisions, native);
    const replacement = changed ? encode(body, retained, turn.value) : undefined;
    return body.deliver(response, replacement, () => {
      if (native && !options.signal.aborted) options.onNativeDelivered?.();
    });
  });
}
