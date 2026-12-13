import { record } from '../domain/record.js';

export type TargetFamily = 'openrouter' | 'vercel' | 'cloudflare' | 'anthropic' | 'explicit';

/** Shared by classifier rerouting and second-stage review. Known hosts have exact URL families. */
export function messagesTarget(base: string): { url: URL; family: TargetFamily } {
  const url = new URL(base);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid trusted classifier target URL');
  }
  const path = url.pathname.replace(/\/+$/, '');
  let family: TargetFamily = 'explicit';
  let valid = true;
  switch (url.hostname) {
    case 'openrouter.ai': family = 'openrouter'; valid = path === '/api/v1'; break;
    case 'ai-gateway.vercel.sh': family = 'vercel'; valid = path === '' || path === '/v1'; break;
    case 'api.anthropic.com': family = 'anthropic'; valid = path === '' || path === '/v1'; break;
    case 'gateway.ai.cloudflare.com':
      family = 'cloudflare'; valid = /^\/v1\/[^/]+\/[^/]+\/anthropic$/.test(path); break;
  }
  if (!valid || (family !== 'explicit' && (url.protocol !== 'https:' || (url.port && url.port !== '443')))) {
    throw new Error('Invalid known-provider classifier URL family');
  }
  const prefix = (family === 'anthropic' || family === 'vercel') && path === '' ? '/v1' : path;
  url.pathname = `${prefix}${family === 'cloudflare' ? '/v1' : ''}/messages`;
  return { url, family };
}

/** Call only after merging the allowed headers for the particular client. */
export function authenticateMessages(headers: Headers, family: TargetFamily, key: string): void {
  // Even trusted extra headers cannot accidentally retain credentials for a different auth scheme.
  for (const name of ['authorization', 'x-api-key', 'api-key', 'proxy-authorization', 'cookie', 'cf-aig-authorization', 'host', 'content-length']) {
    headers.delete(name);
  }
  headers.set('content-type', 'application/json');
  if (!headers.has('anthropic-version')) headers.set('anthropic-version', '2023-06-01');
  if (family === 'cloudflare') headers.set('cf-aig-authorization', `Bearer ${key}`);
  else if (family === 'anthropic') headers.set('x-api-key', key);
  else headers.set('authorization', `Bearer ${key}`);
}

/** The caller owns the outgoing object. Only routing fields may be pinned here. */
export function pinMessagesRouting(
  prepared: Record<string, unknown>, family: TargetFamily, pin: Record<string, unknown>,
): void {
  if (family === 'openrouter') {
    prepared.provider = {
      ...(record(prepared.provider) ? prepared.provider : {}),
      ...(record(pin.provider) ? pin.provider : {}),
      only: ['anthropic'], allow_fallbacks: false,
    };
  } else if (family === 'vercel') {
    const options = record(prepared.providerOptions) ? prepared.providerOptions : {};
    const pinned = record(pin.providerOptions) ? pin.providerOptions : {};
    prepared.providerOptions = {
      ...options, ...pinned,
      gateway: {
        ...(record(options.gateway) ? options.gateway : {}),
        ...(record(pinned.gateway) ? pinned.gateway : {}),
        only: ['anthropic'],
      },
    };
  } else {
    // Explicit/native targets may have trusted routing extensions, never replace source content.
    for (const key of ['provider', 'providerOptions']) {
      if (Object.hasOwn(pin, key)) prepared[key] = pin[key];
    }
  }
}
