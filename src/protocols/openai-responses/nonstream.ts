import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { unique, decide } from '../decisions.js';
import { blockedText } from '../denial.js';
import { ResponsesResponseError } from '../errors.js';
import { JsonBody } from '../json-body.js';
import { jsonBytes, parsedJsonBound, stringEnd } from '../json-size.js';
import { turnDecisionTimeout } from '../limits.js';
import type { ResponseAccounting } from '../response-budget.js';
import { observeJson } from '../shadow.js';
import type { AdapterOptions, RequestContext } from '../types.js';
import { execution, callFor, blockedMessage } from './safety.js';

export { parsedJsonBound as parsedBound } from '../json-size.js';

function space(source: string, start: number): number {
  while ([' ', '\n', '\r', '\t'].includes(source[start] ?? '')) start++;
  return start;
}
function valueEnd(source: string, start: number): number {
  if (source[start] === '"') return stringEnd(source, start);
  if (source[start] === '{' || source[start] === '[') {
    let depth = 0;
    for (let i = start; i < source.length; i++) {
      if (source[i] === '"') i = stringEnd(source, i) - 1;
      else if (source[i] === '{' || source[i] === '[') depth++;
      else if ((source[i] === '}' || source[i] === ']') && --depth === 0) return i + 1;
    }
    return source.length;
  }
  let end = start;
  while (end < source.length && ![',', '}', ']', ' ', '\n', '\r', '\t'].includes(source[end]!)) end++;
  return end;
}
/** Locate a direct JSON property without parsing/copying its payload. Last duplicate wins. */
function propertySpan(source: string, key: string, start = 0): [number, number] | undefined {
  let cursor = space(source, start);
  if (source[cursor++] !== '{') return undefined;
  cursor = space(source, cursor);
  let found: [number, number] | undefined;
  while (source[cursor] === '"') {
    const end = stringEnd(source, cursor);
    const field: unknown = end - cursor <= key.length * 6 + 2 ? JSON.parse(source.slice(cursor, end)) : undefined;
    const value = space(source, space(source, end) + 1);
    const stop = valueEnd(source, value);
    if (field === key) found = [value, stop];
    cursor = space(source, stop);
    if (source[cursor] !== ',') break;
    cursor = space(source, cursor + 1);
  }
  return found;
}
/** Reserve only the parsed representation of actual LAST-typed reasoning items. */
function reasoningParsedBound(source: string): number {
  const output = propertySpan(source, 'output');
  if (!output || source[output[0]] !== '[') return 0;
  let size = 0;
  let cursor = space(source, output[0] + 1);
  while (cursor < output[1] && source[cursor] !== ']') {
    const stop = valueEnd(source, cursor);
    const type = propertySpan(source, 'type', cursor);
    if (type && type[1] - type[0] <= 'reasoning'.length * 6 + 2 && JSON.parse(source.slice(type[0], type[1])) === 'reasoning') size += parsedJsonBound(source, cursor, stop);
    cursor = space(source, stop);
    if (source[cursor] !== ',') break;
    cursor = space(source, cursor + 1);
  }
  return size;
}

function validate(body: JsonBody) {
  const value = body.parse(source => {
    const sizing = body.reserve(2048, 2048);
    try { return reasoningParsedBound(source); } finally { body.release(sizing); }
  });
  if (!record(value) || !Array.isArray(value.output)) throw new ResponsesResponseError('Invalid Responses output');
  const output: unknown[] = value.output;
  // callFor parses the arguments, so reserve each representation first.
  let executionCount = 0;
  for (const item of output) if (execution(item)) {
    executionCount++;
    if (item.type === 'function_call' && typeof item.arguments === 'string') body.reserve(parsedJsonBound(item.arguments));
  }
  body.reserve(output.length * 64 + executionCount * 256);
  const calls = output.filter(execution).map(callFor);
  unique(calls);
  const ids = new Set<string>();
  for (const item of output) if (record(item) && item.id != null) {
    if (typeof item.id !== 'string' || !item.id || ids.has(item.id)) {
      throw new ResponsesResponseError('Invalid or duplicate output item identity');
    }
    ids.add(item.id);
  }
  if (calls.length && value.status !== 'completed' && value.status !== 'incomplete') {
    throw new ResponsesResponseError('Incomplete Responses execution');
  }
  return { value, output, ids, calls };
}

function rewrite(body: JsonBody, turn: ReturnType<typeof validate>, decisions: ReadonlyMap<string, Verdict>): boolean {
  const { output, ids, calls } = turn;
  const callsByItem = new Map(calls.map(call => [call.raw, call]));
  let number = 0;
  let rewritten = false;
  for (let index = 0; index < output.length; index++) {
    const item: unknown = output[index];
    if (!execution(item)) continue;
    const call = callsByItem.get(item)!;
    const verdict = decisions.get(call.id)!;
    if (verdict.outcome === 'allow') continue;
    let id: string;
    do { id = `msg_amp_${number++}`; } while (ids.has(id));
    ids.add(id);
    // explanation is capped at 4096 UTF-16 units; include its intermediates,
    // the 256-unit tool name, escaping expansion and replacement structure.
    const replacementLease = body.reserve(6 * (4096 + 256 + 256) * 3);
    const replacement = blockedMessage(id, blockedText(call, verdict));
    replacementLease.resize(jsonBytes(replacement) * 2 + 4096);
    output[index] = replacement;
    rewritten = true;
  }
  return rewritten;
}

function encode(body: JsonBody, { value, output }: ReturnType<typeof validate>) {
  body.dropRaw();
  const size = jsonBytes(value);
  let reasoning = 0;
  for (const item of output) if (record(item) && item.type === 'reasoning') reasoning += jsonBytes(item);
  const serialized = body.reserve(size * 2, reasoning * 2);
  try {
    const source = JSON.stringify(value);
    const lease = body.reserve(size, reasoning);
    return { bytes: new TextEncoder().encode(source), lease };
  } finally { body.release(serialized); }
}

export async function transformResponsesNonstream(
  response: Response, context: RequestContext, options: AdapterOptions, accounting?: ResponseAccounting,
): Promise<Response> {
  if (!response.body) return response;
  if (options.mode === 'shadow') return observeJson(response, context, options, transformResponsesNonstream);
  return JsonBody.transform(response.body, 'responses', options.signal, accounting, async body => {
    const turn = validate(body);
    const started = Date.now();
    const decisions = await decide(turn.calls, context, options);
    if (Date.now() - started >= turnDecisionTimeout(options, turn.calls.length)) throw new ResponsesResponseError('Decision deadline exceeded');
    if (options.signal.aborted) throw new ResponsesResponseError('Response cancelled');
    const changed = rewrite(body, turn, decisions);
    return body.deliver(response, changed ? encode(body, turn) : undefined);
  });
}
