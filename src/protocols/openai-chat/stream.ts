import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { decide } from '../decisions.js';
import { blockedText } from '../denial.js';
import { ChatResponseError } from '../errors.js';
import { jsonBytes, utf8Bytes } from '../json-size.js';
import type { ResponseAccounting } from '../response-budget.js';
import { observeStream } from '../shadow.js';
import { encodeSse, type SseFrame } from '../sse.js';
import { StreamSession, type StreamTurn } from '../stream-session.js';
import type { AdapterOptions, RequestContext, ToolCall } from '../types.js';
import { choiceOf, reasoningSize } from './safety.js';
import { ChatTools } from './tools.js';

type Chunk = Record<string, unknown>;
type Headers = Pick<SseFrame, 'event' | 'id'>;
interface Held {
  raw: Uint8Array;
  value: Chunk;
  split: boolean;
  stripUsage: boolean;
  headers: Headers;
}

/** Split safe text immediately. Hold execution, finish, authoritative usage and DONE until EOF. */
class ChatTurn implements StreamTurn {
  readonly protocol = 'chat';
  private readonly tools: ChatTools;
  private readonly held: Held[] = [];
  private calls = new Map<number, ToolCall>();
  private decisions?: Promise<Map<string, Verdict>>;
  private usage?: Uint8Array;
  private done?: Uint8Array;

  constructor(
    private readonly session: StreamSession,
    private readonly context: RequestContext,
    private readonly options: AdapterOptions,
  ) {
    this.tools = new ChatTools(session);
  }

  frameIdleError() { return new ChatResponseError('Chat idle deadline exceeded'); }

  private encode(value: Chunk, frame?: Headers): Uint8Array {
    const size = jsonBytes(value);
    const reasoning = reasoningSize(value);
    const headers = utf8Bytes(frame?.event ?? '') + utf8Bytes(frame?.id ?? '') + 32;
    let properties = 0;
    for (const key in value) if (Object.hasOwn(value, key)) properties++;
    const peak = size * 5 + headers * 3 + properties * 128 + 2048;
    const lease = this.session.budget.reserve(peak, Math.min(peak, reasoning * 5));
    try {
      const bytes = encodeSse({
        data: JSON.stringify(value),
        ...(frame?.event === undefined ? {} : { event: frame.event }),
        ...(frame?.id === undefined ? {} : { id: frame.id }),
      });
      lease.resize(bytes.byteLength, Math.min(bytes.byteLength, reasoning));
      this.session.register(bytes, lease);
      return bytes;
    } catch (error) { lease.release(); throw error; }
  }

  private hold(frame: SseFrame, value: Chunk, split: boolean, stripUsage: boolean): void {
    // The parser releases its semantic strings after accept. Retain the headers for later rewrites.
    const { event, id } = frame;
    this.session.reserve(((event?.length ?? 0) + (id?.length ?? 0)) * 2 + 256);
    this.held.push({ raw: frame.raw, value, split, stripUsage, headers: { event, id } });
  }

  accept(frame: SseFrame): void {
    if (!frame.complete) throw new ChatResponseError('Incomplete Chat SSE frame');
    if (!frame.data) return this.session.enqueue(frame.raw);
    if (frame.data === '[DONE]') {
      if (!this.decisions || this.done) throw new ChatResponseError('Unexpected Chat DONE');
      this.done = frame.raw;
      this.session.reserve(((frame.event?.length ?? 0) + (frame.id?.length ?? 0)) * 2 + 256);
      return;
    }
    if (this.done) throw new ChatResponseError('Chat data after DONE');
    if (frame.jsonComplete === false || frame.jsonAmbiguous) throw new ChatResponseError('Invalid Chat SSE JSON');

    const lease = this.session.reserveParsed(frame.raw, frame.data, 256);
    let value: unknown;
    try { value = JSON.parse(frame.data); } catch { throw new ChatResponseError('Invalid Chat SSE JSON'); }
    const choice = choiceOf(value, true);
    if (!record(value)) throw new ChatResponseError('Invalid Chat chunk');
    if (value.usage != null) {
      if (!record(value.usage) || this.usage) throw new ChatResponseError('Duplicate or invalid Chat usage');
      this.usage = choice ? this.encode({ ...value, choices: [] }, frame) : frame.raw;
      if (!choice) return;
    }
    if (choice && this.processChoice(frame, value, choice)) return;
    this.session.enqueue(frame.raw);
    this.session.release(lease);
  }

  /** True when the original frame must be withheld, including any split execution suffix. */
  private processChoice(frame: SseFrame, value: Chunk, choice: Chunk): boolean {
    if (this.decisions) throw new ChatResponseError('Chat choice after finish');
    if (!record(choice.delta)) throw new ChatResponseError('Invalid Chat delta');
    const delta = choice.delta;
    const fragments = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    if (fragments.length) {
      if (!this.tools.size) {
        this.session.startCompletion(() => new ChatResponseError('Chat completion deadline exceeded'));
        this.session.startKeepalive();
      }
      this.tools.append(fragments);
    }
    if (choice.finish_reason != null) {
      this.calls = this.tools.complete(choice.finish_reason);
      this.decisions = decide([...this.calls.values()], this.context, { ...this.options, signal: this.session.signal });
      // Validation continues through DONE and EOF while the provider runs.
      void this.decisions.catch(() => undefined);
    }

    const hasUsage = value.usage != null;
    if (fragments.length || choice.finish_reason != null) {
      const safe = { ...delta };
      delete safe.tool_calls;
      const split = Object.keys(safe).length > 0;
      if (split) {
        this.session.enqueue(this.encode({ ...value, choices: [{ ...choice, delta: safe, finish_reason: null }], usage: undefined }, frame));
      }
      this.hold(frame, value, split, hasUsage);
      return true;
    }
    if (!this.tools.size && !hasUsage) return false;
    const split = Object.keys(delta).length > 0;
    if (split && !hasUsage) return false;
    if (split) this.session.enqueue(this.encode({ ...value, choices: [{ ...choice, delta }], usage: undefined }, frame));
    this.hold(frame, value, split, hasUsage);
    return true;
  }

  async finish(): Promise<void> {
    if (!this.decisions || !this.done) throw new ChatResponseError('Incomplete Chat turn');
    const decisions = await this.decisions;
    this.session.signal.throwIfAborted();
    const denied = new Set<number>();
    for (const [index, call] of this.calls) if (decisions.get(call.id)?.outcome !== 'allow') denied.add(index);
    for (let index = 0; index < this.held.length; index++) {
      const entry = this.held[index]!;
      delete this.held[index];
      this.releaseChoice(entry, denied, decisions);
    }
    this.held.length = 0;
    if (this.usage) this.session.enqueue(this.usage);
    this.session.enqueue(this.done);
    this.usage = this.done = undefined;
  }

  private releaseChoice(entry: Held, denied: Set<number>, decisions: Map<string, Verdict>): void {
    const { value, split, stripUsage } = entry;
    const choice = choiceOf(value, true);
    if (!choice || !record(choice.delta)) throw new ChatResponseError('Invalid retained Chat delta');
    if (choice.finish_reason != null) {
      for (const [index, call] of this.calls) if (denied.has(index)) {
        const verdict = decisions.get(call.id);
        if (!verdict) throw new ChatResponseError('Missing Chat decision');
        const explanation = this.session.reserve(32_768);
        const delta = { content: blockedText(call, verdict) };
        this.session.enqueue(this.encode({ ...value, choices: [{ ...choice, delta, finish_reason: null }], usage: undefined }));
        this.session.release(explanation);
      }
    }
    const fragments = Array.isArray(choice.delta.tool_calls) ? choice.delta.tool_calls : [];
    const allowed = fragments.filter(fragment => record(fragment) && !denied.has(Number(fragment.index)));
    const allDenied = choice.finish_reason === 'tool_calls' && denied.size === this.tools.size;
    if (!split && !stripUsage && allowed.length === fragments.length && !allDenied) return this.session.enqueue(entry.raw);

    const delta: Chunk = split ? {} : { ...choice.delta };
    if (allowed.length) delta.tool_calls = allowed;
    else delete delta.tool_calls;
    const finish_reason = allDenied ? 'stop' : choice.finish_reason;
    if (Object.keys(delta).length || finish_reason != null || (!stripUsage && value.usage != null)) {
      const chunk = { ...value, ...(stripUsage ? { usage: undefined } : {}), choices: [{ ...choice, delta, finish_reason }] };
      this.session.enqueue(this.encode(chunk, entry.headers));
    }
    this.session.discard(entry.raw);
  }

  dispose(): void {
    this.held.length = 0;
    this.usage = this.done = this.decisions = undefined;
    this.tools.clear();
    this.calls.clear();
  }
}

export function transformChatStream(
  source: ReadableStream<Uint8Array>, context: RequestContext, options: AdapterOptions, accounting?: ResponseAccounting,
): ReadableStream<Uint8Array> {
  if (options.mode === 'shadow') return observeStream(source, context, options, transformChatStream);
  const session = new StreamSession(options, accounting);
  return session.open(source, new ChatTurn(session, context, options));
}
