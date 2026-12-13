import { record } from '../../domain/record.js';
import { ResponsesResponseError } from '../errors.js';
import { jsonBytes, utf8Bytes } from '../json-size.js';
import { encodeEvent } from '../sse.js';
import type { StreamSession } from '../stream-session.js';
import type { ResponseItems, TerminalSnapshot } from './items.js';

type Event = Record<string, unknown>;

/** Own the wire sequence and the ordered suffix, including interleaved executions. */
export class ResponsesOutput {
  private sequence = -1;
  private readonly queue: { raw: Uint8Array; event?: Event }[] = [];

  constructor(private readonly session: StreamSession, private readonly items: ResponseItems) {}

  hold(raw: Uint8Array, event?: Event): void {
    this.session.reserve(256);
    this.queue.push({ raw, event });
  }

  clear(): void { this.queue.length = 0; }

  private reasoningJson(value: Event): { whole: boolean; bytes: number } {
    const text = value.type === 'response.output_text.delta' || value.type === 'response.output_text.done'
      || ((value.type === 'response.content_part.added' || value.type === 'response.content_part.done')
        && record(value.part) && value.part.type === 'output_text');
    const indexed = typeof value.output_index === 'number' ? this.items.reasoningAt(value.output_index) : false;
    const whole = String(value.type).includes('reasoning') || (record(value.item) && value.item.type === 'reasoning')
      || (record(value.part) && value.part.type === 'reasoning_text') || (indexed ?? !text);
    let bytes = 0;
    if (record(value.response) && Array.isArray(value.response.output)) {
      for (const item of value.response.output) if (record(item) && item.type === 'reasoning') bytes += jsonBytes(item);
    }
    return { whole, bytes };
  }

  /** Only a semantically unchanged event can reuse the original bytes. */
  emit(value: Event, original?: Uint8Array): void {
    const number = value.sequence_number;
    if (original && (number === undefined || (typeof number === 'number' && Number.isSafeInteger(number) && number > this.sequence))) {
      if (typeof number === 'number') this.sequence = number;
      this.session.enqueue(original);
      return;
    }
    if (!Number.isSafeInteger(this.sequence + 1)) throw new ResponsesResponseError('Outgoing sequence number overflow');
    let properties = 0;
    for (const key in value) if (Object.hasOwn(value, key)) properties++;
    const json = jsonBytes(value) + 64;
    const header = utf8Bytes(String(value.type)) + 16;
    const peak = json * 5 + header * 3 + properties * 128 + 1024;
    const reasoning = this.reasoningJson(value);
    const subset = reasoning.bytes * 5 + (reasoning.bytes ? properties * 128 + 1024 : 0);
    const allocation = this.session.budget.reserve(peak, reasoning.whole ? peak : Math.min(peak, subset));
    try {
      const bytes = encodeEvent({ ...value, sequence_number: ++this.sequence });
      allocation.resize(bytes.byteLength + 256, reasoning.whole ? bytes.byteLength : Math.min(bytes.byteLength, reasoning.bytes));
      this.session.register(bytes, allocation);
      this.session.enqueue(bytes);
    } catch (error) { allocation.release(); throw error; }
    if (original) this.session.discard(original);
  }

  private blockChain(index: number, message: Record<string, unknown>, phase: 'start' | 'done'): void {
    const id = message.id;
    if (phase === 'start') {
      this.emit({ type: 'response.output_item.added', output_index: index, item: { ...message, status: 'in_progress', content: [] } });
      this.emit({ type: 'response.content_part.added', item_id: id, output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      return;
    }
    if (!Array.isArray(message.content) || !record(message.content[0])) throw new ResponsesResponseError('Invalid blocked message');
    const content = message.content[0]; const text = content.text;
    this.emit({ type: 'response.output_text.delta', item_id: id, output_index: index, content_index: 0, delta: text });
    this.emit({ type: 'response.output_text.done', item_id: id, output_index: index, content_index: 0, text });
    this.emit({ type: 'response.content_part.done', item_id: id, output_index: index, content_index: 0, part: content });
    this.emit({ type: 'response.output_item.done', output_index: index, item: message });
  }

  release(terminal: TerminalSnapshot, replacements: ReadonlyMap<number, Event>): void {
    const started = new Set<number>();
    for (let cursor = 0; cursor < this.queue.length; cursor++) {
      const { raw, event } = this.queue[cursor]!;
      delete this.queue[cursor];
      if (!event) { this.session.enqueue(raw); continue; }
      const index = event.output_index;
      const message = typeof index === 'number' ? replacements.get(index) : undefined;
      if (typeof index === 'number' && message) {
        if (event.type === 'response.output_item.added') {
          this.blockChain(index, message, 'start');
          started.add(index);
        } else if (event.type === 'response.output_item.done') {
          if (!started.has(index)) this.blockChain(index, message, 'start');
          this.blockChain(index, message, 'done');
        }
        this.session.discard(raw);
      } else if (event === terminal.event && replacements.size) {
        this.session.reserve(terminal.output.length * 32 + 2048 + 128);
        const output = terminal.output.map((item, index) => replacements.get(index) ?? item);
        // Never pass the original frame here, even if its sequence number is monotonic.
        this.emit({ ...event, response: { ...terminal.response, output } });
        this.session.discard(raw);
      } else this.emit(event, raw);
    }
    this.clear();
  }
}
