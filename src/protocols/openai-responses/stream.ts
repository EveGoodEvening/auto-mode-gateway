import { record } from '../../domain/record.js';
import type { Verdict } from '../../domain/verdict.js';
import { bounded, decideCall } from '../decisions.js';
import { blockedText } from '../denial.js';
import { ResponsesResponseError } from '../errors.js';
import { turnDecisionTimeout } from '../limits.js';
import type { ResponseAccounting, ResponseReservation } from '../response-budget.js';
import { observeStream } from '../shadow.js';
import type { SseFrame } from '../sse.js';
import { StreamSession, type StreamTurn } from '../stream-session.js';
import type { AdapterOptions, RequestContext, ToolCall } from '../types.js';
import { ResponseItems, type TerminalSnapshot } from './items.js';
import { ResponsesOutput } from './output.js';
import { blockedMessage, execution } from './safety.js';

type Event = Record<string, unknown>;
const stateFields = ['item', 'response', 'output', 'output_index', 'item_id', 'content_index', 'delta', 'part', 'arguments', 'input'];

function sensitive(name: string): boolean {
  return name.startsWith('response.output_item.') || name.startsWith('response.function_call_arguments.')
    || name.startsWith('response.custom_tool_call_input.') || name === 'response.completed' || name === 'response.incomplete';
}

/** Start serialized decisions at output_item.done, but publish only after validating the whole turn. */
class ResponsesTurn implements StreamTurn {
  readonly protocol = 'responses';
  private readonly workspace: ResponseReservation;
  private readonly items: ResponseItems;
  private readonly output: ResponsesOutput;
  private terminal = false;
  private snapshot?: TerminalSnapshot;
  private started = 0;
  private decisionCalls = 0;
  private decisionDeadline = Infinity;
  private decisionTimer?: NodeJS.Timeout;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly session: StreamSession,
    private readonly context: RequestContext,
    private readonly options: AdapterOptions,
  ) {
    this.workspace = session.budget.reserve(8192);
    this.items = new ResponseItems(session, call => this.schedule(call));
    this.output = new ResponsesOutput(session, this.items);
  }

  reasoningAt = (index: number) => this.items.reasoningAt(index);
  frameIdleError() { return new ResponsesResponseError('Upstream idle deadline exceeded'); }

  private schedule(call: ToolCall): Promise<Verdict> {
    if (!this.decisionCalls) this.started = Date.now();
    const extended = this.started + turnDecisionTimeout(this.options, ++this.decisionCalls);
    if (extended !== this.decisionDeadline) {
      this.decisionDeadline = extended;
      clearTimeout(this.decisionTimer);
      this.decisionTimer = setTimeout(
        () => this.session.abort(new ResponsesResponseError('Decision deadline exceeded')),
        Math.max(0, extended - Date.now()),
      );
    }
    const { signal } = this.session;
    const decision = this.chain.then(async () => {
      if (signal.aborted) throw new ResponsesResponseError('Response cancelled');
      return decideCall(call, this.context, this.options, signal, this.decisionDeadline - Date.now());
    });
    this.chain = decision.catch(() => undefined);
    return decision;
  }

  accept(frame: SseFrame): void {
    if (!frame.complete) throw new ResponsesResponseError('Incomplete SSE frame');
    if (!frame.data || frame.data === '[DONE]') {
      if (frame.data === '[DONE]' && !this.terminal) throw new ResponsesResponseError('Incomplete Responses turn');
      if (frame.data === '[DONE]' && this.items.size) this.output.hold(frame.raw);
      else this.session.enqueue(frame.raw);
      return;
    }
    if (frame.jsonComplete !== true || frame.jsonAmbiguous !== false) {
      throw new ResponsesResponseError('Unclassifiable Responses event');
    }
    const parsed = this.session.reserveParsed(frame.raw, frame.data, 128);
    const value: unknown = JSON.parse(frame.data);
    if (!record(value) || typeof value.type !== 'string') throw new ResponsesResponseError('Invalid Responses event');
    const type = value.type;
    if (frame.event && frame.event !== type && (sensitive(frame.event) || sensitive(type))) {
      throw new ResponsesResponseError('Conflicting execution event identity');
    }
    frame.releaseSemantic();
    const control = (type === 'error' || type === 'ping') && !stateFields.some(key => Object.hasOwn(value, key));
    if (this.terminal && !control) throw new ResponsesResponseError('Event after terminal Responses snapshot');
    this.validateSnapshot(type, value);
    if (!this.items.size && execution(value.item)) {
      this.session.startCompletion(() => new ResponsesResponseError('Completion deadline exceeded'));
      this.session.startKeepalive();
    }
    this.items.track(type, value);
    if (type === 'response.failed') throw new ResponsesResponseError('Upstream Responses failure');
    if (this.items.size && !control) {
      this.output.hold(frame.raw, value);
    } else {
      this.output.emit(value, frame.raw);
      this.session.release(parsed);
    }
  }

  private validateSnapshot(type: string, value: Event): void {
    const terminal = type === 'response.completed' || type === 'response.incomplete';
    if (record(value.response) && !terminal && Array.isArray(value.response.output) && value.response.output.some(execution)) {
      throw new ResponsesResponseError('Untracked initial execution snapshot');
    }
    if (Array.isArray(value.output) && value.output.some(execution)) throw new ResponsesResponseError('Untracked execution snapshot');
    if (terminal) {
      const validated = this.items.validateTerminal(type, value);
      this.terminal = true;
      if (this.items.size) this.snapshot = validated;
    }
  }

  private async replacements(ids: Set<unknown>) {
    this.session.reserve(this.items.size * 512 + 1024 + 128);
    const replacements = new Map<number, Event>();
    let generated = 0;
    for (const [index, item] of this.items.completed()) {
      const verdict = await bounded(item.decision, this.decisionDeadline - Date.now(), this.session.signal);
      if (verdict.outcome === 'allow') continue;
      this.session.reserve(32_768 + 128);
      let id: string;
      do { id = 'msg_amp_' + generated++; } while (ids.has(id));
      ids.add(id);
      replacements.set(index, blockedMessage(id, blockedText(item.call, verdict)));
    }
    return replacements;
  }

  async finish(): Promise<void> {
    if (!this.terminal) throw new ResponsesResponseError('Incomplete Responses turn');
    if (!this.snapshot) return;
    const replacements = await this.replacements(this.snapshot.ids);
    if (this.session.signal.aborted) throw new ResponsesResponseError('Response cancelled');
    if (Date.now() >= this.decisionDeadline) throw new ResponsesResponseError('Decision deadline exceeded');
    this.output.release(this.snapshot, replacements);
    clearTimeout(this.decisionTimer);
    this.items.clear();
    this.snapshot = undefined;
    this.session.releaseRetained();
  }

  dispose(): void {
    clearTimeout(this.decisionTimer);
    this.output.clear();
    this.items.clear();
    this.snapshot = undefined;
    this.workspace.release();
  }
}

export function transformResponsesStream(
  source: ReadableStream<Uint8Array>, context: RequestContext, options: AdapterOptions, accounting?: ResponseAccounting,
): ReadableStream<Uint8Array> {
  if (options.signal.aborted) {
    const reason: unknown = options.signal.reason ?? new ResponsesResponseError('Response cancelled');
    void source.cancel(reason).catch(() => undefined);
    return new ReadableStream<Uint8Array>({ start(controller) { controller.error(reason); } });
  }
  if (options.mode === 'shadow') return observeStream(source, context, options, transformResponsesStream);
  const session = new StreamSession(options, accounting);
  return session.open(source, new ResponsesTurn(session, context, options));
}
