import { JsonRetentionScanner, type JsonRetention, type JsonRetentionProtocol } from './json-retention.js';
import type { ResponseBudget, ResponseReservation } from './response-budget.js';

const DATA_NEWLINE = new Uint8Array([10]);

export interface SseRetention {
  readonly reasoningBytes: number;
  readonly jsonComplete: boolean;
  readonly jsonAmbiguous: boolean;
}

/** Zero-copy data fields with exactly the semantic LF joining used by SSE. */
export function* sseDataSegments(raw: Uint8Array): Iterable<Uint8Array> {
  let cursor = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? 3 : 0;
  let first = true;
  while (cursor < raw.length) {
    const start = cursor;
    while (cursor < raw.length && raw[cursor] !== 10 && raw[cursor] !== 13) cursor++;
    const end = cursor;
    if (raw[cursor++] === 13 && raw[cursor] === 10) cursor++;
    if (end - start < 4 || raw[start] !== 100 || raw[start + 1] !== 97 || raw[start + 2] !== 116 || raw[start + 3] !== 97) continue;
    if (end - start !== 4 && raw[start + 4] !== 58) continue;
    let value = Math.min(end, start + 5);
    if (raw[value] === 32) value++;
    if (!first) yield DATA_NEWLINE;
    first = false;
    yield raw.subarray(value, end);
  }
}

export function hasMultilineData(raw: Uint8Array): boolean {
  for (const segment of sseDataSegments(raw)) if (segment === DATA_NEWLINE) return true;
  return false;
}

const reasoningItems = new Set(['thinking', 'redacted_thinking', 'signature', 'reasoning']);
const reasoningParts = new Set(['thinking_delta', 'redacted_thinking_delta', 'signature_delta', 'reasoning_text']);
type ReasoningIndex = (index: number) => boolean | undefined;

function scanFrame(frame: Uint8Array, protocol: JsonRetentionProtocol, budget?: ResponseBudget) {
  const scanner = new JsonRetentionScanner(protocol, 'event', budget);
  try {
    let length = 0;
    for (const segment of sseDataSegments(frame)) {
      length += segment.byteLength;
      scanner.feed(segment);
    }
    return length ? scanner.finish() : undefined;
  } finally { scanner.finish(); }
}

/** A transport chunk may contain several events. Preview associations within the chunk
 * without mutating the adapter's validated state or downgrading known reasoning. */
function reasoningFrame(
  info: JsonRetention, protocol: JsonRetentionProtocol, preview: Map<number, boolean>,
  metadata?: ResponseReservation, reasoningIndex?: ReasoningIndex,
): boolean {
  const { type, outputIndex, itemType, partType } = info;
  const lifecycle = protocol === 'responses'
    ? type === 'response.output_item.added' || type === 'response.output_item.done'
    : type === 'content_block_start';
  if (lifecycle && outputIndex !== undefined && itemType !== undefined) {
    const known = preview.get(outputIndex) ?? reasoningIndex?.(outputIndex);
    if (!preview.has(outputIndex)) metadata?.resize(metadata.bytes + 128);
    preview.set(outputIndex, known === true || reasoningItems.has(itemType));
  }
  const indexed = outputIndex === undefined ? false : preview.get(outputIndex) ?? reasoningIndex?.(outputIndex);
  const text = type === 'response.output_text.delta' || type === 'response.output_text.done'
    || ((type === 'response.content_part.added' || type === 'response.content_part.done') && partType === 'output_text');
  return !!type?.includes('reasoning') || reasoningItems.has(itemType ?? '') || reasoningParts.has(partType ?? '') || (indexed ?? !text);
}

/** Exact JSON spelling/duplicate semantics; uncertainty keeps the whole frame reserved. */
export function classifySseRetention(
  raw: Uint8Array, protocol: JsonRetentionProtocol, reasoningIndex?: ReasoningIndex,
  budget?: ResponseBudget, partialPrefix = false,
): SseRetention {
  const metadata = budget?.reserve(256);
  const preview = new Map<number, boolean>();
  let total = 0;
  let frameStart = 0;
  let cursor = 0;
  let first = true;
  let jsonComplete = true;
  let jsonAmbiguous = false;
  try {
    while (cursor < raw.length) {
      const lineStart = cursor;
      while (cursor < raw.length && raw[cursor] !== 10 && raw[cursor] !== 13) cursor++;
      if (cursor === raw.length) break;
      const lineEnd = cursor;
      if (raw[cursor++] === 13 && raw[cursor] === 10) cursor++;
      const bomBlank = lineStart === 0 && lineEnd === 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
      if (lineStart !== lineEnd && !bomBlank) continue;
      const frame = raw.subarray(frameStart, cursor);
      if (first && partialPrefix) {
        total += frame.byteLength;
        jsonComplete = false;
        jsonAmbiguous = true;
      } else {
        const info = scanFrame(frame, protocol, budget);
        if (info) {
          jsonComplete &&= info.complete;
          jsonAmbiguous ||= info.ambiguous;
          const whole = !info.complete || info.ambiguous || reasoningFrame(info, protocol, preview, metadata, reasoningIndex);
          total += whole ? frame.byteLength : Math.min(frame.byteLength, info.reasoningBytes + info.pendingBytes);
        }
      }
      first = false;
      frameStart = cursor;
    }
    const tail = raw.length - frameStart;
    return { reasoningBytes: total + tail, jsonComplete: jsonComplete && tail === 0, jsonAmbiguous: jsonAmbiguous || tail > 0 };
  } finally { preview.clear(); metadata?.release(); }
}
