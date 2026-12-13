import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { ResponsesResponseError } from '../errors.js';
import { parsedJsonBound, utf8Bytes } from '../json-size.js';
import { MAX_TOOL_BYTES } from '../limits.js';
import type { ResponseReservation } from '../response-budget.js';
import type { StreamSession } from '../stream-session.js';
import type { ToolCall } from '../types.js';
import { callFor, execution, same, sameExecution } from './safety.js';

type Item = Record<string, unknown>;
interface Pending {
  initial: Item;
  parameters: string;
  parameterBytes: number;
  parameterId?: string;
  parameterReservation?: ResponseReservation;
  delta: boolean;
  parametersDone?: string;
}
interface Completed {
  final: Item;
  call: ToolCall;
  decision: Promise<Verdict>;
}
export interface TerminalSnapshot {
  event: Item;
  response: Item;
  output: unknown[];
  ids: Set<unknown>;
}

function indexOf(value: Item): number {
  if (typeof value.output_index !== 'number' || !Number.isSafeInteger(value.output_index) || value.output_index < 0) {
    throw new ResponsesResponseError('Invalid output index');
  }
  return value.output_index;
}

function checkCompletion(item: Pending, final: Item): void {
  const { initial } = item;
  for (const key of ['type', 'id', 'call_id', 'name', 'action', 'encrypted_function_args']) {
    if (initial[key] != null && !same(initial[key], final[key])) throw new ResponsesResponseError('Contradictory execution identity');
  }
  if (!sameExecution({ namespace: initial.namespace }, { namespace: final.namespace })) {
    throw new ResponsesResponseError('Contradictory execution namespace');
  }
  for (const key of ['arguments', 'input']) {
    const before = initial[key];
    const after = final[key];
    if (before !== undefined && (typeof before !== 'string' || typeof after !== 'string' || !after.startsWith(before))) {
      throw new ResponsesResponseError('Contradictory execution parameters');
    }
  }
  if (item.parameterId !== undefined && item.parameterId !== final.id) {
    throw new ResponsesResponseError('Contradictory parameter item identity');
  }
  const field = final.type === 'custom_tool_call' ? 'input' : 'arguments';
  if (final.type !== 'local_shell_call' && ((item.delta && item.parameters !== final[field])
      || (item.parametersDone !== undefined && item.parametersDone !== final[field]))) {
    throw new ResponsesResponseError('Contradictory completed parameters');
  }
}

/** Bind each output index to one identity from its first event through the terminal snapshot. */
export class ResponseItems {
  private readonly lifecycle = new Map<number, { type: string; id: unknown; done: boolean }>();
  private readonly tools = new Map<number, Pending | Completed>();

  constructor(
    private readonly session: StreamSession,
    private readonly decide: (call: ToolCall) => Promise<Verdict>,
  ) {}

  get size() { return this.tools.size; }

  reasoningAt(index: number): boolean | undefined {
    const item = this.lifecycle.get(index);
    return item && item.type === 'reasoning';
  }

  clear(): void { this.tools.clear(); this.lifecycle.clear(); }

  private reserve(bytes: number) { return this.session.reserve(bytes + 128); }

  track(type: string, value: Item): void {
    const item = value.item;
    if (record(item) && item.type === 'tool_search_call' && item.execution !== 'server') {
      throw new ResponsesResponseError('Unsupported client tool-search execution');
    }
    if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      this.trackItem(indexOf(value), item, type === 'response.output_item.done');
    } else if (execution(item)) {
      throw new ResponsesResponseError('Untracked execution item');
    } else if (type.startsWith('response.function_call_arguments.') || type.startsWith('response.custom_tool_call_input.')) {
      this.parameters(indexOf(value), type, value);
    }
  }

  private trackItem(index: number, item: unknown, done: boolean): void {
    if (!record(item) || typeof item.type !== 'string') throw new ResponsesResponseError('Invalid output item');
    const previous = this.lifecycle.get(index);
    if (previous && !done) throw new ResponsesResponseError('Repeated output item');
    if (previous && (previous.done || previous.type !== item.type || (previous.id != null && previous.id !== item.id))) {
      throw new ResponsesResponseError('Contradictory completed output item');
    }
    if (!previous) this.reserve(512 + item.type.length * 2 + (typeof item.id === 'string' ? item.id.length * 2 : 0));
    this.lifecycle.set(index, { type: item.type, id: item.id, done });

    if (execution(item)) {
      if (done) this.complete(index, item);
      else this.begin(index, item);
    } else if (this.tools.has(index)) throw new ResponsesResponseError('Contradictory execution item type');
  }

  private begin(index: number, initial: Item): void {
    const value = initial.type === 'custom_tool_call' ? initial.input : initial.type === 'function_call' ? initial.arguments : '';
    if (value !== undefined && typeof value !== 'string') throw new ResponsesResponseError('Invalid initial execution parameters');
    const parameters = value ?? '';
    const parameterBytes = utf8Bytes(parameters);
    if (parameterBytes > MAX_TOOL_BYTES) throw new ResponsesResponseError('Execution parameters exceed 1 MiB');
    this.reserve(512);
    this.tools.set(index, { initial, parameters, parameterBytes, delta: false });
  }

  private parameters(index: number, type: string, value: Item): void {
    const item = this.tools.get(index);
    const expected = type.startsWith('response.custom_tool_call_input.') ? 'custom_tool_call' : 'function_call';
    if (!item || 'final' in item || item.initial.type !== expected) throw new ResponsesResponseError('Untracked execution parameters');
    if (value.item_id != null) {
      if (typeof value.item_id !== 'string' || (item.initial.id != null && value.item_id !== item.initial.id)
          || (item.parameterId !== undefined && value.item_id !== item.parameterId)) {
        throw new ResponsesResponseError('Contradictory parameter item identity');
      }
      item.parameterId = value.item_id;
    }
    if (type.endsWith('.delta')) {
      if (typeof value.delta !== 'string') throw new ResponsesResponseError('Invalid execution delta');
      const deltaBytes = utf8Bytes(value.delta);
      if (item.parameterBytes + deltaBytes > MAX_TOOL_BYTES) throw new ResponsesResponseError('Execution parameters exceed 1 MiB');
      const next = this.reserve((item.parameters.length + value.delta.length) * 2 + 128);
      item.parameters += value.delta;
      this.session.release(item.parameterReservation);
      item.parameterReservation = next;
      item.parameterBytes += deltaBytes;
      item.delta = true;
    } else if (type.endsWith('.done')) {
      const parameters = expected === 'custom_tool_call' ? value.input : value.arguments;
      if (typeof parameters !== 'string' || utf8Bytes(parameters) > MAX_TOOL_BYTES
          || (item.delta && item.parameters !== parameters) || item.parametersDone !== undefined) {
        throw new ResponsesResponseError('Contradictory completed parameters');
      }
      item.parametersDone = parameters;
    } else throw new ResponsesResponseError('Unsupported execution parameter event');
  }

  private complete(index: number, final: Item): void {
    const item = this.tools.get(index);
    if (item) {
      if ('final' in item) throw new ResponsesResponseError('Repeated execution completion');
      checkCompletion(item, final);
      item.parameters = '';
      this.session.release(item.parameterReservation);
    }
    if (final.type === 'function_call' && typeof final.arguments === 'string') this.reserve(parsedJsonBound(final.arguments));
    this.reserve(512);
    const call = callFor(final);
    this.tools.set(index, { final, call, decision: this.decide(call) });
  }

  *completed(): IterableIterator<[number, Completed]> {
    for (const [index, item] of this.tools) {
      if (!('final' in item)) throw new ResponsesResponseError('Incomplete execution item');
      yield [index, item];
    }
  }

  validateTerminal(type: string, event: Item): TerminalSnapshot {
    const { response } = event;
    if (!record(response) || !Array.isArray(response.output)) throw new ResponsesResponseError('Invalid terminal Responses snapshot');
    if (response.status != null && response.status !== type.slice('response.'.length)) {
      throw new ResponsesResponseError('Contradictory terminal response status');
    }
    const output: unknown[] = response.output;
    this.reserve((this.size + this.lifecycle.size + output.length) * 256 + 2048);
    const ids = new Set<unknown>();
    const callIds = new Set<string>();
    for (const [index, item] of this.completed()) {
      const snapshot = output[index];
      if (!record(snapshot) || !sameExecution(item.final, snapshot)) throw new ResponsesResponseError('Contradictory terminal execution snapshot');
      if (callIds.has(item.call.id)) throw new ResponsesResponseError('Duplicate tool ID');
      callIds.add(item.call.id);
    }
    for (const [index, item] of output.entries()) {
      if (record(item) && item.id != null) {
        if (typeof item.id !== 'string' || !item.id || ids.has(item.id)) throw new ResponsesResponseError('Duplicate or invalid output item identity');
        ids.add(item.id);
      }
      if (execution(item) && !this.tools.has(index)) throw new ResponsesResponseError('Untracked terminal execution snapshot');
      if (execution(item) && item.status != null && item.status !== 'completed') throw new ResponsesResponseError('Incomplete terminal execution item');
    }
    for (const [index, state] of this.lifecycle) {
      const item = output[index];
      if (!state.done || !record(item) || item.type !== state.type || (state.id != null && item.id !== state.id)) {
        throw new ResponsesResponseError('Contradictory terminal output lifecycle');
      }
    }
    return { event, response, output, ids };
  }
}
