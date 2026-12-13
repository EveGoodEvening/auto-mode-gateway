import { record } from './record.js';

/** A complete execution input; incomplete/invalid inputs never reach a decision callback. */
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
  raw: unknown;
}

export const REQUEST_PROTOCOLS = ['anthropic-messages', 'openai-responses', 'openai-chat'] as const;
export type RequestProtocol = typeof REQUEST_PROTOCOLS[number];

/** Extracted metadata only. Forward the original request bytes, never this parsed view. */
export interface RequestContext {
  model?: string;
  system?: unknown;
  tools?: unknown[];
  messages?: unknown[];
  safeguards?: unknown;
  stream: boolean;
  classifier_context?: unknown;
  /** Latest user message text, including explicit empty text; excludes nested tool results. */
  lastUserText?: string;
  /** Authenticated ingress metadata; never extracted from model-generated output. */
  source?: {
    headers: Headers;
    route: string;
    identity?: string;
    session_id?: string;
    agent_version?: string;
  };
}

/** Stop at the latest user message even when it has no user-authored text. */
export function extractLatestUserText(messages: readonly unknown[], textTypes: readonly string[] = ['text', 'input_text']): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!record(message) || message.role !== 'user'
      || (message.type !== undefined && message.type !== 'message')) continue;
    if (typeof message.content === 'string') return message.content;
    if (!Array.isArray(message.content)) return '';
    return message.content.flatMap((block: unknown) => {
      if (!record(block) || typeof block.type !== 'string' || !textTypes.includes(block.type)
        || typeof block.text !== 'string') return [];
      return [block.text];
    }).join('\n');
  }
  return '';
}
