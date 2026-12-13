import { record } from '../domain/record.js';

export function utf8Bytes(value: string, start = 0, end = value.length): number {
  let size = 0;
  for (let i = start; i < end; i++) {
    const code = value.charCodeAt(i);
    if (code < 128) size++;
    else if (code < 2048) size += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < end && value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) { size += 4; i++; }
    else size += 3;
  }
  return size;
}

/** JSON text size in UTF-8 bytes or UTF-16 code units, without serializing it. */
function stringSize(value: string, utf16: boolean): number {
  let size = 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) size += 2;
    else if (code < 32) size += 6;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) { size += utf16 ? 2 : 4; index++; }
    else if (code >= 0xd800 && code <= 0xdfff) size += 6;
    else if (utf16 || code < 128) size++;
    else size += code < 2048 ? 2 : 3;
  }
  return size;
}

function jsonSize(value: unknown, utf16: boolean): number {
  if (typeof value === 'string') return stringSize(value, utf16);
  if (value === null) return 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  if (Array.isArray(value)) {
    let size = 2 + Math.max(0, value.length - 1);
    for (const item of value) size += jsonSize(item, utf16);
    return size;
  }
  let size = 2;
  let count = 0;
  if (record(value)) for (const key in value) {
    if (Object.hasOwn(value, key)) size += (count++ ? 1 : 0) + stringSize(key, utf16) + 1 + jsonSize(value[key], utf16);
  }
  return size;
}

export function jsonBytes(value: unknown): number { return jsonSize(value, false); }
export function jsonCharacters(value: unknown): number { return jsonSize(value, true); }

export function stringEnd(source: string, start: number): number {
  for (let index = start + 1; index < source.length; index++) {
    if (source[index] === '\\') index++;
    else if (source[index] === '"') return index + 1;
  }
  return source.length;
}

/** Bound decoded strings and lexical structure before parsing, without copying payloads. */
function measureParsed(source: string, start: number, end: number, scalars: 'any' | 'json'): number {
  let bytes = (end - start) * 2;
  for (let index = start; index < end; index++) {
    const char = source[index]!;
    if (char === '"') { bytes += 128; index = stringEnd(source, index) - 1; }
    else if (char === '{' || char === '[' || char === ':') bytes += 128;
    else if (scalars === 'json' ? '-0123456789tfn'.includes(char) : !',]} \n\r\t'.includes(char)) {
      bytes += 128;
      while (index + 1 < end && !',]} \n\r\t'.includes(source[index + 1]!)) index++;
    }
  }
  return bytes;
}

/** Messages also charges unrecognized tokens, including opaque event data. */
export function parsedBound(source: string, start = 0, end = source.length): number {
  return measureParsed(source, start, end, 'any');
}

/** The OpenAI formats count scalar starts in the JSON grammar before parsing. */
export function parsedJsonBound(source: string, start = 0, end = source.length): number {
  return measureParsed(source, start, end, 'json');
}

export function parsedValueBound(value: unknown): number {
  if (typeof value === 'string') return value.length * 2 + 128;
  if (Array.isArray(value)) { let bytes = 128; for (const item of value) bytes += parsedValueBound(item); return bytes; }
  if (record(value)) {
    let bytes = 128;
    for (const key in value) if (Object.hasOwn(value, key)) bytes += key.length * 2 + 256 + parsedValueBound(value[key]);
    return bytes;
  }
  return 128;
}
