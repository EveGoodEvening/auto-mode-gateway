import { unique } from '../decisions.js';
import { AnthropicResponseError } from '../errors.js';
import { jsonBytes, jsonCharacters, parsedBound } from '../json-size.js';
import { MAX_TOOL_BYTES } from '../limits.js';
import type { ResponseReservation } from '../response-budget.js';
import type { StreamSession } from '../stream-session.js';
import type { ToolCall } from '../types.js';
import { parseToolInput, validateToolBlock } from './safety.js';

interface PendingTool {
  block: Record<string, unknown>;
  fragments: string[];
  bytes: number;
  fragmentLeases: ResponseReservation[];
}

/** Keep the original block for audit and associate decisions with the wire index. */
export class AnthropicTools {
  readonly calls: ToolCall[] = [];
  readonly callIndices = new Map<string, number>();
  private readonly active = new Map<number, PendingTool>();
  private readonly indices = new Set<number>();
  private readonly ids = new Set<string>();
  private readonly semantic: ResponseReservation;

  constructor(private readonly session: StreamSession) {
    this.semantic = session.reserve(0);
  }

  get seen(): boolean { return this.indices.size > 0; }
  get incomplete(): boolean { return this.active.size > 0; }
  has(index: number): boolean { return this.active.has(index); }

  begin(index: unknown, block: Record<string, unknown>, stopped: boolean): void {
    if (stopped || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || this.indices.has(index)) {
      throw new AnthropicResponseError('Invalid tool block index');
    }
    if (typeof block.id !== 'string' || this.ids.has(block.id)) throw new AnthropicResponseError('Duplicate or invalid tool ID');
    const validation = this.session.budget.reserve(jsonCharacters(block.input) * 2 + jsonBytes(block.input));
    try { validateToolBlock(block); } finally { validation.release(); }
    this.ids.add(block.id);
    this.indices.add(index);
    this.active.set(index, { block, fragments: [], bytes: 0, fragmentLeases: [] });
  }

  append(index: unknown, fragment: unknown, lease: ResponseReservation): void {
    const pending = typeof index === 'number' ? this.active.get(index) : undefined;
    if (!pending || typeof fragment !== 'string') {
      throw new AnthropicResponseError('Orphan or invalid tool input delta', 'unparseable');
    }
    pending.bytes += Buffer.byteLength(fragment);
    if (pending.bytes > MAX_TOOL_BYTES) throw new AnthropicResponseError('Tool input exceeds 1 MiB');
    pending.fragments.push(fragment);
    pending.fragmentLeases.push(lease);
  }

  private parse(pending: PendingTool): void {
    // The joined string, parsed value and potential partial-JSON diagnostics overlap.
    const before = this.semantic.bytes;
    this.semantic.resize(before + pending.bytes * 2);
    const joined = pending.fragments.join('');
    const parsedBytes = parsedBound(joined);
    this.semantic.resize(this.semantic.bytes + parsedBytes * 2);
    pending.block.input = parseToolInput(joined);
    pending.fragments.length = 0;
    for (const lease of pending.fragmentLeases) this.session.release(lease);
    pending.fragmentLeases.length = 0;
    this.semantic.resize(before + parsedBytes);
  }

  complete(index: number): void {
    const pending = this.active.get(index)!;
    const { block } = pending;
    if (pending.fragments.length) {
      if (Object.keys(block.input as Record<string, unknown>).length) {
        throw new AnthropicResponseError('Conflicting initial and streamed tool input', 'unparseable');
      }
      this.parse(pending);
    }
    const id = block.id as string;
    this.calls.push({ id, name: block.name as string, input: block.input, raw: block });
    this.callIndices.set(id, index);
    this.active.delete(index);
  }

  validateEnd(): void {
    if (this.incomplete) {
      // Preserve diagnostics for malformed fragments without making any call eligible.
      for (const pending of this.active.values()) if (pending.fragments.length) this.parse(pending);
      throw new AnthropicResponseError('Incomplete tool response at EOF', 'unparseable');
    }
    unique(this.calls);
  }

  clear(): void {
    this.calls.length = 0;
    this.callIndices.clear();
    this.active.clear();
    this.indices.clear();
    this.ids.clear();
  }
}
