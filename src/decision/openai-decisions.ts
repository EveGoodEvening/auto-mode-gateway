import { record } from '../domain/record.js';
import { QUESTION_IDS, isProbability } from '../domain/verdict.js';
import { parseUsage } from './accounting.js';
import { ScoringProvider } from './scoring.js';
import { DecisionError, type Answers, type DecisionUsage, type DecisionState, type ProviderConfig, type Questions } from './types.js';

/** Both native OpenAI and Vercel expose POST /v1/decisions; preserve complete endpoints. */
export function openAIDecisionsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new DecisionError('configuration');
  const path = url.pathname.replace(/\/+$/, '');
  if (!path) url.pathname = '/v1/decisions';
  else if (path.endsWith('/v1')) url.pathname = `${path}/decisions`;
  else url.pathname = path;
  return url.toString();
}

/** https://developers.openai.com/api/reference/resources/decisions/methods/create */
export function parseOpenAIDecisionsResponse(value: unknown): { answers: Answers; usage: DecisionUsage; model?: string } {
  if (!record(value) || value.refusal || value.error || !Array.isArray(value.answers) || value.answers.length !== QUESTION_IDS.length) {
    throw new DecisionError('invalid_response');
  }
  const answers = {} as Answers;
  for (const answer of value.answers) {
    if (!record(answer) || answer.type !== 'predicate' || answer.refusal) throw new DecisionError('invalid_response');
    const name = QUESTION_IDS.find(id => id === answer.name);
    if (!name || Object.hasOwn(answers, name) || !isProbability(answer.probability)) throw new DecisionError('invalid_response');
    answers[name] = answer.probability;
  }
  for (const name of QUESTION_IDS) {
    if (!Object.hasOwn(answers, name)) throw new DecisionError('invalid_response');
  }
  const usage = parseUsage(value.usage);
  return { answers, usage, ...(typeof value.model === 'string' ? { model: value.model } : {}) };
}

function payload(state: DecisionState, questions: Questions) {
  const predicates = QUESTION_IDS.map((name) => {
    const question = questions[name];
    return { type: 'predicate', name, instructions: `${question.instructions}\nTrue: ${question.criteria.true}\nFalse: ${question.criteria.false}` };
  });
  return { input: JSON.stringify(state), questions: predicates };
}

/** https://vercel.com/docs/ai-gateway/sdks-and-apis/openai-decisions */
export class OpenAIDecisionsProvider extends ScoringProvider {
  constructor(id: string, config: ProviderConfig, timeoutMs: number) {
    super(id, config, timeoutMs, {
      endpoint: openAIDecisionsUrl,
      payload,
      parse: parseOpenAIDecisionsResponse,
    });
  }
}
