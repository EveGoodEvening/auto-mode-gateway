import { describe, expect, it } from 'vitest';
import { jsonBytes, jsonCharacters, parsedBound as messagesBound } from '../../src/protocols/anthropic/nonstream.js';
import { parsedBound as responsesBound } from '../../src/protocols/openai-responses/nonstream.js';
import { jsonBytes as responsesBytes, utf8Bytes } from '../../src/protocols/openai-responses/safety.js';

describe('JSON sizing across the public protocol helpers', () => {
  it('counts exact UTF-16 and UTF-8 output for escaped keys, controls, pairs and lone surrogates', () => {
    const controls = Array.from({ length: 32 }, (_, index) => String.fromCharCode(index)).join('');
    for (const value of [
      null, true, false, 1.234e-20, -0, [], {}, controls, '\ud800', '\udc00',
      { ['"\\' + controls]: [NaN, Infinity, 'é中🧪', { ['\ud800']: '\ud800🚀\udc00' }] },
    ]) {
      const expected = JSON.stringify(value);
      expect(jsonBytes(value)).toBe(Buffer.byteLength(expected));
      expect(responsesBytes(value)).toBe(Buffer.byteLength(expected));
      expect(jsonCharacters(value)).toBe(expected.length);
    }
  });

  it('handles arbitrary UTF-16 subranges, including a split surrogate pair', () => {
    const text = 'aé测🧪\ud800b';
    for (let start = 0; start <= text.length; start++) {
      for (let end = start; end <= text.length; end++) {
        expect(utf8Bytes(text, start, end)).toBe(Buffer.byteLength(text.slice(start, end)));
      }
    }
  });

  it('accounts for strings, properties, containers and scalars inside a bounded slice', () => {
    const input = '{"a\\"b": [false, null, -1.2e3, "[]{}:"]}';
    const source = '[true,' + input + ',42]';
    for (const bound of [messagesBound, responsesBound]) {
      expect(bound(input)).toBe(input.length * 2 + 8 * 128);
      expect(bound(source, 6, 6 + input.length)).toBe(bound(input));
    }
  });

  it('retains the two original estimates for malformed scalar tokens before rejection', () => {
    expect(messagesBound('???')).toBe(6 + 128);
    expect(responsesBound('???')).toBe(6);
  });
});
