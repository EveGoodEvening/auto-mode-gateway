import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { blockedText } from '../denial.js';
import { jsonBytes, jsonCharacters } from '../json-size.js';
import type { ResponseReservation } from '../response-budget.js';
import { assertSseField } from '../sse.js';
import type { StreamSession } from '../stream-session.js';
import type { ToolCall } from '../types.js';
import { safeguardResults } from './safety.js';
import type { AnthropicTools } from './tools.js';

type Event = Record<string, unknown>;
type Decisions = ReadonlyMap<string, Verdict>;

export function encodeMessageEvent(session: StreamSession, event: Record<string, unknown>, reasoning = false): Uint8Array {
  const { budget } = session;
  const type = event.type;
  assertSseField('event', type);
  const jsonSize = jsonBytes(event);
  const jsonUnits = jsonCharacters(event);
  const temporary = budget.reserve(jsonUnits * 2, reasoning ? jsonUnits * 2 : 0);
  let lease: ResponseReservation | undefined;
  try {
    const json = JSON.stringify(event);
    const size = 16 + Buffer.byteLength(type) + jsonSize;
    const templateUnits = 16 + type.length + json.length;
    temporary.resize(jsonUnits * 2 + templateUnits * 2, reasoning ? jsonUnits * 2 + templateUnits * 2 : 0);
    lease = budget.reserve(size + 256, reasoning ? size : 0);
    const raw = new TextEncoder().encode(`event: ${type}\ndata: ${json}\n\n`);
    session.register(raw, lease);
    return raw;
  } catch (error) { lease?.release(); throw error; }
  finally { temporary.release(); }
}

function nativeBound(calls: readonly ToolCall[], decisions: Decisions): number {
  let bound = 512;
  for (const call of calls) {
    bound += call.id.length * 6 + 256 + (decisions.get(call.id)?.outcome === 'allow' ? 0 : 32 * 1024);
  }
  return bound;
}

/** Preserve the ordered suffix, replacing blocked tools at their original indices. */
export class MessagesOutput {
  private readonly held: { raw: Uint8Array; event?: Event }[] = [];
  private lastDelta?: Event;

  constructor(private readonly session: StreamSession, private readonly native: boolean) {}

  hold(raw: Uint8Array, event?: Event, reasoning = false): void {
    if (reasoning) {
      const lease = this.session.budget.claimBytes(raw);
      if (lease.reasoning < raw.byteLength) lease.resize(lease.bytes, raw.byteLength);
    }
    if (event?.type === 'message_delta') this.lastDelta = event;
    this.held.push({ raw, event });
  }

  private emit(event: Event): void {
    this.session.enqueue(encodeMessageEvent(this.session, event));
  }

  private construct(bound: number, create: () => Event): void {
    const temporary = this.session.budget.reserve(bound);
    try { this.emit(create()); } finally { temporary.release(); }
  }

  private denial(index: number, call: ToolCall, verdict: Verdict): void {
    this.emit({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
    this.construct(32 * 1024, () => ({
      type: 'content_block_delta', index, delta: { type: 'text_delta', text: blockedText(call, verdict) },
    }));
    this.emit({ type: 'content_block_stop', index });
  }

  release(tools: AnthropicTools, decisions: Decisions): void {
    const { calls, callIndices } = tools;
    const blocked = new Map<number, ToolCall>();
    for (const call of calls) {
      if (decisions.get(call.id)?.outcome !== 'allow') blocked.set(callIndices.get(call.id)!, call);
    }
    const allDenied = calls.length > 0 && blocked.size === calls.length;
    const emitted = new Set<number>();
    const retired: Uint8Array[] = [];
    for (const { raw, event } of this.held) {
      const index = event?.index;
      if (!this.native && typeof index === 'number' && typeof event?.type === 'string'
          && event.type.startsWith('content_block_') && blocked.has(index)) {
        const call = blocked.get(index)!;
        if (!emitted.has(index)) this.denial(index, call, decisions.get(call.id)!);
        emitted.add(index);
        retired.push(raw);
      } else if (event?.type === 'message_delta' && (this.native ? event === this.lastDelta : allDenied)) {
        this.construct(this.native ? nativeBound(calls, decisions) : 512, () => {
          const delta = record(event.delta) ? { ...event.delta } : {};
          if (this.native) delta.safeguard_results = safeguardResults(calls, decisions);
          else delta.stop_reason = 'end_turn';
          return { ...event, delta };
        });
        retired.push(raw);
      } else {
        if (this.native && event?.type === 'message_stop' && !this.lastDelta) {
          this.construct(nativeBound(calls, decisions), () => ({
            type: 'message_delta', delta: { safeguard_results: safeguardResults(calls, decisions) },
          }));
        }
        this.session.enqueue(raw);
      }
    }
    // The originals remain charged throughout serialization of the complete replacement.
    this.clear();
    for (const raw of retired) this.session.discard(raw);
  }

  clear(): void { this.held.length = 0; this.lastDelta = undefined; }
}
