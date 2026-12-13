import { record } from '../domain/record.js';
import { QUESTION_IDS, isProbability } from '../domain/verdict.js';
import { parseUsage } from './accounting.js';
import { ScoringProvider } from './scoring.js';
import { DecisionError, type Answers, type DecisionUsage, type ProviderConfig, type Questions } from './types.js';

export { estimateCost } from './accounting.js';

/** Configured complete endpoints are preserved, including Cloudflare run/model paths. */
export function systemOneUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new DecisionError('configuration');
  const path = url.pathname.replace(/\/+$/, '');
  if (!path || path === '/api') url.pathname = `${path}/v1/systemone`;
  else if (path.endsWith('/v1')) url.pathname = `${path}/systemone`;
  else url.pathname = path;
  return url.toString();
}

/** Primary schema: https://docs.typesafe.ai/api/system-one (noul answer objects). */
export function parseSystemOneResponse(value: unknown, questions: Questions): { answers: Answers; usage: DecisionUsage; model?: string } {
  if (!record(value)) throw new DecisionError('invalid_response');
  // An explicitly unsuccessful envelope must never be accepted through top-level answers.
  if ((value.success !== undefined && value.success !== true) || (Array.isArray(value.errors) && value.errors.length > 0)) throw new DecisionError('invalid_response');
  if (!Object.hasOwn(value, 'answers') && Object.hasOwn(value, 'result')) {
    if (value.success !== true || (Array.isArray(value.errors) && value.errors.length > 0) || !record(value.result)) throw new DecisionError('invalid_response');
    value = value.result;
  }
  if (!record(value) || value.refusal || !record(value.answers)) throw new DecisionError('invalid_response');
  const answers = {} as Answers;
  for (const id of Object.keys(questions) as (keyof Answers)[]) {
    const answer = value.answers[id];
    if (!record(answer) || answer.type !== 'noul' || answer.refusal || !isProbability(answer.noul)) throw new DecisionError('invalid_response');
    answers[id] = answer.noul;
  }
  // Questions are the resolved six-question policy, never a partial provider-defined set.
  for (const id of QUESTION_IDS) {
    if (!Object.hasOwn(answers, id)) throw new DecisionError('invalid_response');
  }
  const usage = parseUsage(value.usage);
  return { answers, usage, ...(typeof value.model === 'string' ? { model: value.model } : {}) };
}

export class SystemOneProvider extends ScoringProvider {
  constructor(id: string, config: ProviderConfig, timeoutMs: number) {
    super(id, config, timeoutMs, {
      endpoint: systemOneUrl,
      payload: (state, questions) => ({ state, questions }),
      parse: parseSystemOneResponse,
    });
  }
}
