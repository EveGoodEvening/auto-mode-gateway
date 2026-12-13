import { record } from '../../domain/record.js';
import { unique } from '../decisions.js';
import { ChatResponseError } from '../errors.js';
import { parsedJsonBound, utf8Bytes } from '../json-size.js';
import { MAX_TOOL_BYTES } from '../limits.js';
import type { ResponseReservation } from '../response-budget.js';
import type { StreamSession } from '../stream-session.js';
import type { ToolCall } from '../types.js';
import { callFor } from './safety.js';

interface Aggregate {
  id: string;
  type?: 'function';
  name: string;
  arguments: string;
  bytes: number;
  lease: ResponseReservation;
}

/** Interleaved fragments are joined by wire index, in first-appearance order. */
export class ChatTools {
  private readonly tools = new Map<number, Aggregate>();

  constructor(private readonly session: StreamSession) {}

  get size(): number { return this.tools.size; }
  clear(): void { this.tools.clear(); }

  append(fragments: readonly unknown[]): void {
    const indices = new Set<number>();
    for (const fragment of fragments) {
      if (!record(fragment) || typeof fragment.index !== 'number' || !Number.isSafeInteger(fragment.index)
          || fragment.index < 0 || indices.has(fragment.index)) {
        throw new ChatResponseError('Invalid Chat tool index');
      }
      const index = fragment.index;
      indices.add(index);
      if (Object.keys(fragment).some(key => !['index', 'id', 'type', 'function'].includes(key))) {
        throw new ChatResponseError('Unsupported Chat tool fragment');
      }
      let tool = this.tools.get(index);
      if (!tool) {
        tool = { id: '', name: '', arguments: '', bytes: 0, lease: this.session.reserve(512) };
        this.tools.set(index, tool);
      }
      if (fragment.type !== undefined) {
        if (fragment.type !== 'function') throw new ChatResponseError('Unsupported Chat tool type');
        tool.type = fragment.type;
      }
      this.extend(tool, fragment);
    }
  }

  private extend(tool: Aggregate, fragment: Record<string, unknown>): void {
    if (fragment.function !== undefined && !record(fragment.function)) throw new ChatResponseError('Invalid Chat function delta');
    const fn = record(fragment.function) ? fragment.function : {};
    if (Object.keys(fn).some(key => !['name', 'arguments'].includes(key))) throw new ChatResponseError('Unsupported Chat function fragment');
    const id = fragment.id === undefined ? '' : fragment.id;
    const name = fn.name === undefined ? '' : fn.name;
    const args = fn.arguments === undefined ? '' : fn.arguments;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof args !== 'string') throw new ChatResponseError('Invalid Chat execution fragment');
    const additional = utf8Bytes(id) + utf8Bytes(name) + utf8Bytes(args);
    if (tool.bytes + additional > MAX_TOOL_BYTES) throw new ChatResponseError('Chat tool exceeds 1 MiB');

    const length = tool.id.length + id.length + tool.name.length + name.length + tool.arguments.length + args.length;
    const next = this.session.reserve(length * 2 + 512);
    tool.id += id;
    tool.name += name;
    tool.arguments += args;
    tool.bytes += additional;
    this.session.release(tool.lease);
    tool.lease = next;
  }

  complete(finishReason: unknown): Map<number, ToolCall> {
    if ((this.size > 0) !== (finishReason === 'tool_calls')) throw new ChatResponseError('Incomplete Chat execution finish');
    const calls = new Map<number, ToolCall>();
    for (const [index, tool] of this.tools) {
      this.session.reserve(parsedJsonBound(tool.arguments) + 512);
      calls.set(index, callFor({ id: tool.id, type: tool.type, function: { name: tool.name, arguments: tool.arguments } }));
    }
    unique([...calls.values()]);
    return calls;
  }
}
