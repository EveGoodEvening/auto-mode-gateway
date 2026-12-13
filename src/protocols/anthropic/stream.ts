import { record } from '../../domain/record.js';
import { decide } from '../decisions.js';
import { AnthropicResponseError } from '../errors.js';
import type { ResponseAccounting, ResponseReservation } from '../response-budget.js';
import { observeStream } from '../shadow.js';
import type { SseFrame } from '../sse.js';
import { StreamSession, type StreamTurn } from '../stream-session.js';
import type { AdapterOptions, RequestContext } from '../types.js';
import { encodeMessageEvent, MessagesOutput } from './output.js';
import { AnthropicTools } from './tools.js';

type Event = Record<string, unknown>;

function sensitive(value: unknown): boolean {
  return typeof value === 'string' && (value.startsWith('content_block_')
    || value === 'message_start' || value === 'message_delta' || value === 'message_stop');
}

/** Only the gateway may supply safeguards. Validate the initial snapshot before any forwarding. */
function sanitize(event: Event, header?: string): boolean {
  if (header && event.type !== undefined && header !== event.type && (sensitive(header) || sensitive(event.type))) {
    throw new AnthropicResponseError('Conflicting execution event identity');
  }
  if (event.type === undefined && header !== undefined) event.type = header;
  let changed = false;
  if (event.type === 'message_start' || header === 'message_start') {
    if (!record(event.message) || !Array.isArray(event.message.content) || event.message.content.length !== 0) {
      throw new AnthropicResponseError('Invalid message_start initial content');
    }
    if ('safeguard_results' in event.message) {
      delete event.message.safeguard_results;
      changed = true;
    }
  }
  if ('safeguard_results' in event || (record(event.delta) && 'safeguard_results' in event.delta)) {
    delete event.safeguard_results;
    if (record(event.delta)) delete event.delta.safeguard_results;
    changed = true;
  }
  return changed;
}

/** One ordered suffix begins at the first tool. Earlier content and controls stay immediate. */
class AnthropicTurn implements StreamTurn {
  readonly protocol = 'anthropic';
  private readonly contentBlocks = new Map<number, boolean>();
  private readonly suffixBlocks = new Set<number>();
  private readonly tools: AnthropicTools;
  private readonly output: MessagesOutput;
  private readonly native: boolean;
  private stopped = false;

  constructor(
    private readonly session: StreamSession,
    private readonly context: RequestContext,
    private readonly options: AdapterOptions,
  ) {
    this.native = options.delivery === 'native' && context.safeguards !== undefined;
    this.tools = new AnthropicTools(session);
    this.output = new MessagesOutput(session, this.native);
  }

  reasoningAt = (index: number) => this.contentBlocks.get(index);

  private opaque(frame: SseFrame): void {
    if (this.tools.seen && frame.event !== 'ping' && frame.event !== 'error') this.output.hold(frame.raw);
    else this.session.enqueue(frame.raw);
  }

  accept(frame: SseFrame): void {
    if (!frame.complete) throw new AnthropicResponseError('Incomplete SSE frame at EOF', 'unparseable');
    if (!frame.data) return this.session.enqueue(frame.raw);
    const lease = this.session.reserveParsed(frame.raw, frame.data);
    let retain = false;
    try {
      let event: unknown;
      try { event = JSON.parse(frame.data); }
      catch {
        if (frame.event?.startsWith('content_block_') || frame.event === 'message_delta' || frame.event === 'message_stop') {
          throw new AnthropicResponseError('Unparseable SSE event', 'unparseable');
        }
        return this.opaque(frame);
      }
      if (!record(event)) {
        if (frame.event?.startsWith('content_block_')) throw new AnthropicResponseError('Invalid SSE execution event');
        return this.opaque(frame);
      }
      const changed = sanitize(event, frame.event);
      const raw = changed
        ? encodeMessageEvent(this.session, event, !!this.session.budget.claimBytes(frame.raw).reasoning)
        : frame.raw;
      retain = this.route(event, raw, lease);
      if (changed) this.session.discard(frame.raw);
    } finally {
      if (!retain) this.session.release(lease);
    }
  }

  /** Return true when the parsed payload must outlive this frame. */
  private route(event: Event, raw: Uint8Array, lease: ResponseReservation): boolean {
    const { type, index, content_block: block, delta } = event;
    if (type === 'ping' || type === 'error') {
      this.session.enqueue(raw);
    } else if (type === 'content_block_start' && record(block) && block.type === 'tool_use') {
      const first = !this.tools.seen;
      this.tools.begin(index, block, this.stopped);
      if (first) {
        for (const open of this.contentBlocks.keys()) this.suffixBlocks.add(open);
        this.session.startCompletion(() => new AnthropicResponseError('Tool completion deadline exceeded'));
      }
      this.output.hold(raw, { type, index });
      return true;
    } else if (type === 'content_block_delta' && record(delta) && delta.type === 'input_json_delta') {
      this.tools.append(index, delta.partial_json, lease);
      this.output.hold(raw, { type, index });
      return true;
    } else if (type === 'content_block_stop' && typeof index === 'number' && this.tools.has(index)) {
      this.tools.complete(index);
      this.output.hold(raw, { type, index });
    } else if (typeof index === 'number' && this.tools.has(index)) {
      throw new AnthropicResponseError('Unexpected event inside tool block');
    } else if (type === 'message_stop' || type === 'message_delta') {
      if (this.tools.incomplete || this.stopped) throw new AnthropicResponseError('Invalid terminal event ordering');
      if (type === 'message_stop') this.stopped = true;
      if (this.tools.seen || this.native) {
        this.output.hold(raw, event);
        return true;
      }
      this.session.enqueue(raw);
    } else {
      this.content(event, raw);
    }
    return false;
  }

  private content(event: Event, raw: Uint8Array): void {
    const { type, index, content_block: block, delta } = event;
    if (type === 'content_block_start' && typeof index === 'number' && record(block)) {
      this.contentBlocks.set(index, block.type === 'thinking' || block.type === 'redacted_thinking'
        || block.type === 'signature' || 'signature' in block);
      if (this.tools.seen) this.suffixBlocks.add(index);
    }
    const reasoning = (typeof index === 'number' && this.contentBlocks.get(index) === true)
      || (record(delta) && (delta.type === 'thinking_delta' || delta.type === 'redacted_thinking_delta' || delta.type === 'signature_delta'));
    if (reasoning && typeof index === 'number' && this.contentBlocks.has(index)) this.contentBlocks.set(index, true);
    if (type === 'content_block_stop' && typeof index === 'number') {
      this.contentBlocks.delete(index);
      this.suffixBlocks.delete(index);
    }
    if (this.tools.seen) this.output.hold(raw, undefined, reasoning);
    else this.session.enqueue(raw);
  }

  async finish(): Promise<void> {
    this.tools.validateEnd();
    if ((this.tools.seen || this.native) && !this.stopped) throw new AnthropicResponseError('Incomplete tool response at EOF', 'unparseable');
    if (this.suffixBlocks.size) throw new AnthropicResponseError('Incomplete content response at EOF', 'unparseable');
    this.session.startKeepalive();
    const decisions = await decide(this.tools.calls, this.context, { ...this.options, signal: this.session.signal });
    this.session.signal.throwIfAborted();
    this.output.release(this.tools, decisions);
    this.dispose();
    this.session.releaseRetained();
  }

  delivered(): void { if (this.native) this.options.onNativeDelivered?.(); }

  dispose(): void {
    this.tools.clear();
    this.contentBlocks.clear();
    this.suffixBlocks.clear();
    this.output.clear();
  }
}

export function transformAnthropicStream(
  source: ReadableStream<Uint8Array>, context: RequestContext, options: AdapterOptions, accounting?: ResponseAccounting,
): ReadableStream<Uint8Array> {
  if (options.mode === 'shadow') return observeStream(source, context, options, transformAnthropicStream);
  const session = new StreamSession(
    { ...options, holdKeepaliveMs: Math.max(1, options.holdKeepaliveMs ?? 5000) },
    accounting, owner => encodeMessageEvent(owner, { type: 'ping' }),
  );
  return session.open(source, new AnthropicTurn(session, context, options));
}
