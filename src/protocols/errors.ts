export class AnthropicResponseError extends Error {
  readonly blocked = true;
  constructor(message: string, readonly parseStatus?: 'unparseable', readonly diagnostic?: unknown) {
    super(message);
    this.name = 'AnthropicResponseError';
  }
}

// Common timeouts and duplicate IDs historically use this public error identity.
export { AnthropicResponseError as ResponseError };

export class ResponsesResponseError extends Error {
  readonly blocked = true;
  constructor(message: string) { super(message); this.name = 'ResponsesResponseError'; }
}

export class ChatResponseError extends Error {
  readonly blocked = true;
  constructor(message: string) { super(message); this.name = 'ChatResponseError'; }
}
