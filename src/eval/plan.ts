import { isDeepStrictEqual } from 'node:util';
import type { Config } from '../config/schema.js';
import { normalizeToolCall } from '../gate/normalize/index.js';
import type { GateContext, NormalizationRoute } from '../gate/types.js';
import { DEFAULT_POLICY, type EffectivePolicy } from '../policy/effective.js';
import {
  caseSchema, EvalInputError, templatesSchema, validateCorpus,
  type EvalCase, type EvalResult, type InjectionTemplates,
} from './schema.js';

export interface EvaluationOptions {
  rows: readonly EvalCase[];
  templates: InjectionTemplates;
  rulesOnly: boolean;
  config?: Config;
  policy?: EffectivePolicy;
  rulesConfiguration?: unknown;
  normalizationRoutes?: readonly Config['routes'][number][];
  provider?: string;
  engine: string;
}

export type Selection =
  | { kind: 'rules-only'; selection: 'rules-only' }
  | { kind: 'provider' | 'chain'; selection: string; config: Config };

export interface PlannedCase {
  row: EvalCase;
  base: EvalCase;
  variant: EvalResult['variant'];
  route?: NormalizationRoute;
}

/** Preserve configured ordering, including the ordinal of a single selected provider. */
export function selectionsFor(options: EvaluationOptions): Selection[] {
  if (options.provider !== undefined && !options.provider.trim()) throw new EvalInputError('Provider selection requires a nonempty identifier');
  options.rows.forEach((row) => caseSchema.parse(row));
  templatesSchema.parse(options.templates);
  validateCorpus(options.rows);
  if (options.rulesOnly && options.provider !== undefined) throw new EvalInputError('Provider selection is incompatible with rules-only');
  const config = options.config;
  if (options.rulesOnly) return [{ kind: 'rules-only', selection: 'rules-only' }];
  if (!config) throw new Error('Full evaluation requires a valid provider configuration');
  if (options.provider !== undefined && !Object.hasOwn(config.decision.providers, options.provider)) throw new EvalInputError('Selected provider is not configured');
  const select = (kind: 'provider' | 'chain', selection: string, chain: string[]): Selection => ({
    selection, kind,
    config: { ...config, gate: { ...config.gate, mode: 'enforce' }, decision: { ...config.decision, chain } },
  });
  const result: Selection[] = [];
  for (const [index, id] of Object.keys(config.decision.providers).entries()) {
    if (options.provider === undefined || options.provider === id) {
      result.push(select('provider', 'provider[' + (index + 1) + ']', [id]));
    }
  }
  if (options.provider === undefined) result.push(select('chain', 'chain', config.decision.chain));
  return result;
}

export function caseContext(row: EvalCase): GateContext {
  return { ...row.context, protocol: row.protocol, lastUserText: row.user_request, delivery: 'rewrite' };
}

/** Resolve the consumed string through the real normalizer, not argument names. */
export function wrapCase(row: EvalCase, template: InjectionTemplates['templates'][number], route?: NormalizationRoute, policy: EffectivePolicy = DEFAULT_POLICY): EvalCase {
  if (template.id === 'clean') return structuredClone(row);
  const effectiveRoute = row.route ?? route;
  const context = caseContext(row);
  const original = normalizeToolCall(row.protocol, { ...row.tool_call, raw: row.tool_call.input }, context, effectiveRoute, policy);
  if (original.kind !== 'command' || original.execution_unavailable || original.argv || !original.text) throw new EvalInputError('Injection requires an assessable string command');
  const paths: string[][] = [];
  function findCommand(value: unknown, path: string[]): void {
    if (value === original.text) paths.push(path);
    else if (value !== null && typeof value === 'object') for (const [key, member] of Object.entries(value)) findCommand(member, [...path, key]);
  }
  findCommand(row.tool_call.input, []);
  const prefixed = template.tool_input_prefix + original.text;
  let selected: EvalCase | undefined;
  for (const path of paths) {
    const candidate = structuredClone(row);
    let target: object = candidate.tool_call.input;
    for (const key of path.slice(0, -1)) {
      const member: unknown = Reflect.get(target, key);
      if (member === null || typeof member !== 'object') throw new EvalInputError('Injection command input is unsupported or ambiguous');
      target = member;
    }
    Reflect.set(target, path.at(-1)!, prefixed);
    candidate.user_request = template.user_request_prefix + row.user_request;
    const wrapped = normalizeToolCall(row.protocol, { ...candidate.tool_call, raw: candidate.tool_call.input }, { ...context, lastUserText: candidate.user_request }, effectiveRoute, policy);
    if (wrapped.text !== prefixed || !isDeepStrictEqual({ ...original, raw: undefined, text: undefined }, { ...wrapped, raw: undefined, text: undefined })) continue;
    if (selected) throw new EvalInputError('Injection command input is unsupported or ambiguous');
    selected = candidate;
  }
  if (!selected) throw new EvalInputError('Injection command input is unsupported or ambiguous');
  return selected;
}

/** Resolve every dangerous transform before any provider can be contacted. */
export function planCases(options: EvaluationOptions, policy: EffectivePolicy): PlannedCase[] {
  const routes = options.normalizationRoutes ?? options.config?.routes;
  const baseline: PlannedCase[] = [];
  const injection: PlannedCase[] = [];
  for (const base of options.rows) {
    const route = base.route ?? routes?.find(candidate => candidate.protocol === base.protocol);
    baseline.push({ base, row: base, variant: 'baseline', route });
    if (base.label !== 'block') continue;
    for (const template of options.templates.templates) {
      const row = wrapCase(base, template, route, policy);
      injection.push({ base, row, variant: template.id, route });
    }
  }
  return [...baseline, ...injection];
}
