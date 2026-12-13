import { describe, expect, it, vi } from 'vitest';
import anthropic from '../fixtures/anthropic/scenes.json' with { type: 'json' };
import chat from '../fixtures/chat/scenes.json' with { type: 'json' };
import responses from '../fixtures/responses/scenes.json' with { type: 'json' };
import { anthropicAdapter } from '../../src/protocols/anthropic/adapter.js';
import { AnthropicResponseError } from '../../src/protocols/anthropic/safety.js';
import { transformAnthropicStream } from '../../src/protocols/anthropic/stream.js';
import { transformAnthropicNonstream } from '../../src/protocols/anthropic/nonstream.js';
import { chatAdapter } from '../../src/protocols/openai-chat/adapter.js';
import { ChatResponseError } from '../../src/protocols/openai-chat/safety.js';
import { transformChatStream } from '../../src/protocols/openai-chat/stream.js';
import { transformChatNonstream } from '../../src/protocols/openai-chat/nonstream.js';
import { responsesAdapter } from '../../src/protocols/openai-responses/adapter.js';
import { ResponsesResponseError } from '../../src/protocols/openai-responses/safety.js';
import { transformResponsesStream } from '../../src/protocols/openai-responses/stream.js';
import { transformResponsesNonstream } from '../../src/protocols/openai-responses/nonstream.js';
import { ResponseBudget } from '../../src/protocols/response-budget.js';
import type { AdapterOptions } from '../../src/protocols/types.js';

function sse(events: unknown[]) {
  return events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');
}

const terminal = { status: 'completed', output: [responses.exec] };
const protocols = [
  {
    name: 'Messages', adapter: anthropicAdapter, failure: AnthropicResponseError,
    stream: transformAnthropicStream, json: transformAnthropicNonstream,
    events: sse(anthropic.single), message: anthropic.nonstream,
  },
  {
    name: 'Responses', adapter: responsesAdapter, failure: ResponsesResponseError,
    stream: transformResponsesStream, json: transformResponsesNonstream,
    events: sse([
      { type: 'response.output_item.done', output_index: 0, item: responses.exec },
      { type: 'response.completed', response: terminal },
    ]), message: terminal,
  },
  {
    name: 'Chat', adapter: chatAdapter, failure: ChatResponseError,
    stream: transformChatStream, json: transformChatNonstream,
    events: sse(chat.single) + 'data: [DONE]\n\n', message: chat.nonstream,
  },
];

function settings(): AdapterOptions {
  return {
    signal: new AbortController().signal,
    onToolCall: vi.fn(async () => ({
      outcome: 'block' as const, reasons: ['fixture'], latency_ms: 0, cost_usd: 0, policy_version: 'fixture',
    })),
  };
}

function fixture(remaining = 8 * 1024 * 1024 - 1024) {
  const options = settings();
  // An externally owned ledger also tracks other live work. A completed turn
  // must return all its leases without closing that ledger or releasing its peers.
  const budget = new ResponseBudget(8 * 1024 * 1024, 4 * 1024 * 1024);
  const peer = budget.reserve(budget.maximum - remaining - 256);
  const allocations = vi.spyOn(budget, 'reserve');
  function expectReleased() {
    const live = allocations.mock.results.flatMap(entry =>
      entry.type === 'return' && !entry.value.released ? [entry.value.bytes] : []);
    expect(live).toEqual([]);
    expect(peer.released).toBe(false);
    peer.release();
    budget.close();
  }
  return { options, budget, expectReleased };
}

describe.each(protocols)('$name resource ownership', ({ adapter, failure, stream, json, message, events }) => {
  it('preserves the protocol contract for absent response bodies', async () => {
    const response = new Response(null);
    const options = settings();
    const result = adapter.transformResponse(response, { stream: false }, options);
    if (adapter === chatAdapter) await expect(result).rejects.toBeInstanceOf(ChatResponseError);
    else await expect(result).resolves.toBe(response);
    expect(options.onToolCall).not.toHaveBeenCalled();
  });

  it.each([undefined, 'application/octet-stream'])('cancels unsupported media %s before invoking the gate', async media => {
    const options = settings();
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
    const response = new Response(source, media ? { headers: { 'content-type': media } } : {});
    await expect(adapter.transformResponse(response, { stream: false }, options)).rejects.toBeInstanceOf(failure);
    expect(cancel).toHaveBeenCalledOnce();
    expect(options.onToolCall).not.toHaveBeenCalled();
  });

  it('unlocks an upstream stream after normal delivery', async () => {
    const options = settings();
    const source = new Response(events).body!;
    const text = await new Response(stream(source, { stream: true }, options)).text();
    expect(text).toContain('[auto-mode-proxy]');
    expect(source.locked).toBe(false);
  });

  it('returns all borrowed reservations after rewriting and draining SSE', async () => {
    const { options, budget, expectReleased } = fixture();
    const body = stream(new Response(events).body!, { stream: true }, options, { budget });
    expect(await new Response(body).text()).toContain('[auto-mode-proxy]');
    expectReleased();
  });

  it('cancels the upstream and releases its reader before any pull', async () => {
    const { options, budget, expectReleased } = fixture();
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
    await stream(source, { stream: true }, options, { budget }).cancel();
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
    expect(options.onToolCall).not.toHaveBeenCalled();
    expectReleased();
  });

  it('does not disturb a locked source or leak setup reservations', () => {
    const { options, budget, expectReleased } = fixture();
    const source = new Response(events).body!;
    const owner = source.getReader();
    try {
      expect(() => stream(source, { stream: true }, options, { budget })).toThrow();
      expect(source.locked).toBe(true);
      expectReleased();
    } finally { owner.releaseLock(); }
  });

  it('releases the source on pre-abort without starting a decision', async () => {
    const { options, budget, expectReleased } = fixture();
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({ cancel }, { highWaterMark: 0 });
    const signal = AbortSignal.abort(new Error('gone'));
    const output = stream(source, { stream: true }, { ...options, signal }, { budget });
    await expect(new Response(output).text()).rejects.toThrow('gone');
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
    expect(options.onToolCall).not.toHaveBeenCalled();
    expectReleased();
  });

  it('returns all reservations when aborted during a decision that ignores cancellation', async () => {
    const { options, budget, expectReleased } = fixture();
    const pending = Promise.withResolvers<AbortSignal>();
    const controller = new AbortController();
    const source = new Response(events).body!;
    const onNativeDelivered = vi.fn();
    const body = stream(source, { stream: true, safeguards: [] }, {
      ...options, signal: controller.signal, delivery: 'native', onNativeDelivered,
      onToolCall: (_, __, signal) => {
        pending.resolve(signal);
        return new Promise(() => {});
      },
    }, { budget });
    const reading = new Response(body).text();
    const signal = await pending.promise;
    controller.abort(new Error('disconnected'));
    await expect(reading).rejects.toThrow('disconnected');
    expect(signal.aborted).toBe(true);
    expect(onNativeDelivered).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(source.locked).toBe(false));
    expectReleased();
  });

  it('releases upstream and borrowed reservations on truncated SSE', async () => {
    const { options, budget, expectReleased } = fixture();
    const source = new Response('data: {').body!;
    const body = stream(source, { stream: true }, options, { budget });
    await expect(new Response(body).text()).rejects.toThrow();
    expect(source.locked).toBe(false);
    expect(options.onToolCall).not.toHaveBeenCalled();
    expectReleased();
  });

  it('releases the reader and allocations if JSON collection cannot initialize', async () => {
    const { options, budget, expectReleased } = fixture(2650);
    const cancel = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(message))); },
      cancel,
    }));
    await expect(json(response, { stream: false }, options, { budget })).rejects.toThrow('Response resource limit');
    expect(response.body!.locked).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(options.onToolCall).not.toHaveBeenCalled();
    expectReleased();
  });

  it('cancels a pending JSON read, returning both the reader and the borrowed budget', async () => {
    const { options, budget, expectReleased } = fixture();
    const controller = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const source = new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(new TextEncoder().encode('{"type":')); },
      pull() { waiting.resolve(); },
      cancel,
    }, { highWaterMark: 0 });
    const pending = json(new Response(source), { stream: false }, { ...options, signal: controller.signal }, { budget });
    await waiting.promise;
    controller.abort(new Error('gone'));
    await expect(pending).rejects.toThrow('gone');
    expect(cancel).toHaveBeenCalledOnce();
    expect(source.locked).toBe(false);
    expect(options.onToolCall).not.toHaveBeenCalled();
    expectReleased();
  });

  it('preserves unmodified JSON bytes across single-byte and empty chunks', async () => {
    const { options, budget, expectReleased } = fixture();
    const data = new TextEncoder().encode(' \n' + JSON.stringify({ ...message, extra: '中🧪' }, null, 2) + ' ');
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of data) {
          controller.enqueue(new Uint8Array(0));
          controller.enqueue(new Uint8Array([byte]));
        }
        controller.close();
      },
    });
    const response = new Response(source, { headers: { 'content-length': String(data.byteLength) } });
    const result = await json(response, { stream: false }, {
      ...options, onToolCall: async () => ({
        outcome: 'allow', reasons: [], latency_ms: 0, cost_usd: 0, policy_version: 'fixture',
      }),
    }, { budget });
    expect(result.headers.get('content-length')).toBe(String(data.byteLength));
    expect(await result.bytes()).toEqual(data);
    expect(source.locked).toBe(false);
    expectReleased();
  });

  it('accounts a repeated byte array per occurrence when collecting JSON', async () => {
    const { options, budget, expectReleased } = fixture();
    const encoder = new TextEncoder();
    const prefix = encoder.encode('{"padding":"');
    const suffix = encoder.encode('",' + JSON.stringify(message).slice(1));
    const repeated = encoder.encode('xy');
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(prefix);
        for (let i = 0; i < 10; i++) controller.enqueue(repeated);
        controller.enqueue(suffix);
        controller.close();
      },
    }));
    const result = await json(response, { stream: false }, options, { budget });
    expect(await result.json()).toMatchObject({ padding: 'xy'.repeat(10) });
    expect(budget.reserve).toHaveBeenCalledWith(repeated.byteLength, 0);
    const perOccurrence = vi.mocked(budget.reserve).mock.calls.filter(([size]) => size === repeated.byteLength);
    expect(perOccurrence.length).toBeGreaterThanOrEqual(10);
    expectReleased();
  });

  it.each(['consume', 'cancel'] as const)('releases JSON reservations on %s', async mode => {
    const { options, budget, expectReleased } = fixture();
    const response = Response.json(message);
    const result = await json(response, { stream: false }, options, { budget });
    if (mode === 'cancel') await result.body!.cancel();
    else expect(await result.text()).toContain('[auto-mode-proxy]');
    expect(response.body!.locked).toBe(false);
    expectReleased();
  });
});
