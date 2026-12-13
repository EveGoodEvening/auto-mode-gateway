import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { unique, decide } from '../decisions.js';
import { blockedText } from '../denial.js';
import { ChatResponseError } from '../errors.js';
import { JsonBody } from '../json-body.js';
import { jsonBytes, parsedJsonBound } from '../json-size.js';
import type { ResponseAccounting } from '../response-budget.js';
import { observeJson } from '../shadow.js';
import type { AdapterOptions, RequestContext, ToolCall } from '../types.js';
import { callFor, choiceOf, reasoningSize } from './safety.js';

function validate(body: JsonBody, value: unknown) {
  const choice = choiceOf(value, false);
  if (!record(value) || !choice || !record(choice.message)) throw new ChatResponseError('Invalid Chat message');
  const message = choice.message;
  const tools = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const calls: ToolCall[] = [];
  for (const tool of tools) {
    if (record(tool) && record(tool.function) && typeof tool.function.arguments === 'string') {
      body.reserve(parsedJsonBound(tool.function.arguments));
    }
    body.reserve(512);
    calls.push(callFor(tool));
  }
  unique(calls);
  if (calls.length && choice.finish_reason !== 'tool_calls') throw new ChatResponseError('Incomplete Chat execution');
  if (!calls.length && choice.finish_reason === 'tool_calls') throw new ChatResponseError('Missing Chat execution');
  if (choice.finish_reason == null) throw new ChatResponseError('Missing Chat finish reason');
  return { value, choice, message, tools, calls };
}

function rewrite(
  body: JsonBody, { value, choice, message, tools }: ReturnType<typeof validate>,
  denied: ToolCall[], decisions: ReadonlyMap<string, Verdict>,
) {
  const rewritten = body.reserve(jsonBytes(value) * 5 + denied.length * 96_000 + 1024, reasoningSize(value) * 5);
  const blocked = new Set(denied.map(call => call.raw));
  const remaining = tools.filter(tool => !blocked.has(tool));
  message.tool_calls = remaining;
  const explanations = denied.map(call => {
    const verdict = decisions.get(call.id);
    if (!verdict) throw new ChatResponseError('Missing Chat decision');
    return blockedText(call, verdict);
  }).join('\n');
  message.content = `${typeof message.content === 'string' ? message.content : ''}${explanations}`;
  if (remaining.length === 0) { delete message.tool_calls; choice.finish_reason = 'stop'; }
  const output = new TextEncoder().encode(JSON.stringify(value));
  rewritten.resize(output.byteLength, Math.min(output.byteLength, reasoningSize(value)));
  return output;
}

export async function transformChatNonstream(
  response: Response, context: RequestContext, options: AdapterOptions, accounting?: ResponseAccounting,
): Promise<Response> {
  if (!response.body) throw new ChatResponseError('Missing Chat body');
  if (options.mode === 'shadow') return observeJson(response, context, options, transformChatNonstream);
  return JsonBody.transform(response.body, 'chat', options.signal, accounting, async body => {
    const value = body.parse((_, reasoning) => reasoning ? reasoning * 2 + 256 : 0);
    const turn = validate(body, value);
    const decisions = await decide(turn.calls, context, options);
    const denied = turn.calls.filter(call => decisions.get(call.id)?.outcome !== 'allow');
    const output = denied.length ? rewrite(body, turn, denied, decisions) : body.bytes;
    const headers = new Headers(response.headers);
    if (denied.length) headers.delete('content-length');
    // Response copies this byte array. Reserve the copy before crossing the boundary.
    body.reserve(output.byteLength, Math.min(output.byteLength, reasoningSize(value)));
    if (!(output.buffer instanceof ArrayBuffer)) throw new ChatResponseError('Shared Chat output buffer');
    const bytes = new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
    return new Response(bytes, { status: response.status, statusText: response.statusText, headers });
  });
}
