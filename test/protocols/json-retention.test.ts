import { describe, expect, it } from 'vitest';
import { JsonRetentionScanner, type JsonRetentionProtocol } from '../../src/protocols/json-retention.js';
import { transformChatNonstream } from '../../src/protocols/openai-chat/nonstream.js';
import { ResponseBudget } from '../../src/protocols/response-budget.js';

const item = '{"type":"message","\\u0074ype":"reasoning","summary":"🧪"}';
const block = '{"type":"redacted_thinking","data":"中"}';
const content = '"keep\\r\\nα"';
const examples: { protocol: JsonRetentionProtocol; source: string; retained: string }[] = [
  {
    protocol: 'responses', retained: item,
    source: '{"output":[],"\\u006futput":[' + item + ',{"type":"reasoning","type":"message"}]}',
  },
  {
    protocol: 'anthropic', retained: block,
    source: '{"type":"message","content":[{"type":"text","text":"ignored"},' + block + ']}',
  },
  {
    protocol: 'chat', retained: content,
    source: '{"choices":[{"message":{"reasoning_content":"old","reasoning_\\u0063ontent":' + content + '}}]}',
  },
];

describe('incremental reasoning accounting', () => {
  it.each(examples)('preserves $protocol decoded keys, last values and byte offsets at every split', ({ protocol, source, retained }) => {
    const bytes = Buffer.from(source);
    for (let split = 0; split <= bytes.length; split++) {
      const scanner = new JsonRetentionScanner(protocol, 'response');
      scanner.feed(bytes.subarray(0, split));
      const pending = scanner.snapshot();
      expect(pending.reasoningBytes + pending.pendingBytes).toBeLessThanOrEqual(split);
      scanner.feed(bytes.subarray(split));
      const result = scanner.finish();
      expect(result).toMatchObject({
        bytes: bytes.length, complete: true, ambiguous: false, pendingBytes: 0,
        reasoningBytes: Buffer.byteLength(retained),
      });
      expect(scanner.finish()).toBe(result);
      expect(scanner.snapshot()).toBe(result);
    }
  });

  it('charges a nested Chat string only once while its enclosing item is pending', () => {
    const prefix = '{"content":[{"reasoning_content":"' + 'x'.repeat(100);
    const scanner = new JsonRetentionScanner('chat', 'response');
    scanner.feed(Buffer.from(prefix));
    expect(scanner.snapshot().pendingBytes).toBe(Buffer.byteLength(prefix.slice(prefix.indexOf('[{') + 1)));
    scanner.feed(Buffer.from('"}]}'));
    expect(scanner.finish().reasoningBytes).toBe(102);
  });

  it('accepts the same Chat extension field with and without a split in its string', async () => {
    const prefix = '{"content":[{"reasoning_content":"' + 'x'.repeat(100);
    const suffix = '"}],"choices":[{"index":0,"message":{"content":"ok"},"finish_reason":"stop"}]}';
    for (const parts of [[prefix + suffix], [prefix, suffix]]) {
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const text of parts) controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
      const result = await transformChatNonstream(new Response(source), { stream: false }, {
        signal: new AbortController().signal,
        onToolCall: async () => { throw new Error('No tools in this response'); },
      });
      expect(await result.text()).toBe(prefix + suffix);
    }
  });

  it.each(['{"output":[', '{"n":-}', '{"n":2.}', '{"n":2e+}', '{"n":01}', '{"n":tru}', '{"n":"\\u00xx"}'])(
    'marks incomplete or malformed JSON as ambiguous and releases every scanner reservation for %s', source => {
      const budget = new ResponseBudget(8192, 8192);
      const scanner = new JsonRetentionScanner('responses', 'response', budget);
      scanner.feed(Buffer.from(source));
      expect(scanner.finish()).toMatchObject({ complete: false, ambiguous: true, pendingBytes: Buffer.byteLength(source) });
      expect(() => scanner.feed(Buffer.from('}'))).toThrow('complete');
      budget.reserve(8192 - 256, 8192 - 256).release();
      budget.close();
    },
  );
});
