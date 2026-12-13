import { createAdapter } from '../adapter.js';
import { extractRequestContext } from '../request-context.js';
import { transformChatStream } from './stream.js';
import { transformChatNonstream } from './nonstream.js';
import { ChatResponseError } from './safety.js';

export const chatAdapter = createAdapter({
  extractRequest: body => extractRequestContext('openai-chat', body),
  stream: transformChatStream,
  nonstream: transformChatNonstream,
  missingBody: () => new ChatResponseError('Missing Chat response body'),
  unsupportedMedia: () => new ChatResponseError('Unsupported Chat response media type'),
});
