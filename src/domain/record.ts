/* The JSON object checks at transport and model boundaries exclude arrays. */
export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
