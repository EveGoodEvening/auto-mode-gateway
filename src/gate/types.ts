import type { Config } from '../config/schema.js';
import type { Action, ActionContext } from '../domain/action.js';
import type { RequestProtocol } from '../domain/request.js';
import type { Verdict } from '../domain/verdict.js';

export type { Action, ActionContext, ActionKind, RecognizedExemption } from '../domain/action.js';
export type { Outcome, Verdict } from '../domain/verdict.js';

export type Protocol = RequestProtocol;
export type NormalizationRoute = Pick<Config['routes'][number], 'tool_map' | 'project_dirs'>;

export interface GateContext extends ActionContext {
  signal?: AbortSignal;
  route?: string;
  protocol?: Protocol;
  agent_hint?: string;
  session_id?: string;
  delivery?: 'safeguard' | 'rewrite' | 'shadow' | 'passthrough';
}

export interface GateStats {
  decisions: number;
  allow: number;
  block: number;
  uncertain: number;
  cache_hits: number;
  provider_failures: number;
  provider_health: Record<string, { successes: number; failures: number }>;
  /** Human approval (present when the gate was created; zero when disabled). */
  human_pending?: number;
  human_approved?: number;
  human_denied?: number;
  human_timeout?: number;
}

export interface Gate {
  decide(action: Action, context: GateContext): Promise<Verdict>;
  stats(): GateStats;
  flushAudit(): Promise<void>;
}
