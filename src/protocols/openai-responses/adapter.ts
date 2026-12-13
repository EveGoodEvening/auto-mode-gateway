import { createAdapter } from '../adapter.js';
import { extractRequestContext } from '../request-context.js';
import { transformResponsesStream } from './stream.js';
import { transformResponsesNonstream } from './nonstream.js';
import { ResponsesResponseError } from './safety.js';

export const responsesAdapter = createAdapter({
  extractRequest: body => extractRequestContext('openai-responses', body),
  stream: transformResponsesStream,
  nonstream: transformResponsesNonstream,
  unsupportedMedia: () => new ResponsesResponseError('Unsupported Responses response media type'),
});
