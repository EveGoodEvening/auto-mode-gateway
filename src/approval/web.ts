import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { Hono, type Context } from 'hono';

import type { Config } from '../config/schema.js';
import { BodyTooLarge, boundedBody } from '../http/request-body.js';
import type { ApprovalBroker, HumanDecision } from './broker.js';

/** Decision bodies are tiny; anything larger is rejected before parsing. */
export const MAX_DECISION_BODY_BYTES = 4096;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type ApprovalConfig = Pick<Config['human_approval'], 'host' | 'token'>;

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Constant-time over fixed-length digests, so neither length nor prefix leaks. */
function tokenMatches(header: string | undefined, expected: Buffer): boolean {
  const supplied = /^Bearer[\t ]+(\S+)$/i.exec(header ?? '')?.[1];
  if (supplied === undefined) return false;
  return timingSafeEqual(digest(supplied), expected);
}

function hostName(host: string): string {
  if (host.startsWith('[')) return host.slice(1, host.indexOf(']')).toLowerCase();
  const colon = host.lastIndexOf(':');
  return (colon > -1 && host.indexOf(':') === colon ? host.slice(0, colon) : host).toLowerCase();
}

/**
 * Without a token (explicit require_token: false), the only protection is
 * reachability. Restrict Host to IP literals, localhost and the configured host so
 * DNS-rebinding pages (whose Origin would equal the rebound Host) cannot read or
 * decide approvals. With a token the check is skipped: a rebound origin cannot read
 * the token from this origin's sessionStorage, and operators may legitimately reach
 * a tokened listener through a hostname or reverse proxy.
 */
function hostAllowed(host: string | undefined, configured: string): boolean {
  if (!host) return false;
  const name = hostName(host);
  return isIP(name) !== 0 || name === 'localhost' || name === hostName(configured);
}

function originMatches(origin: string, host: string | undefined): boolean {
  if (!host) return false;
  try { return new URL(origin).host.toLowerCase() === host.toLowerCase(); }
  catch { return false; }
}

async function boundedText(request: Request, limit: number): Promise<string | undefined> {
  let bytes: Uint8Array | undefined;
  try { bytes = await boundedBody(request, limit, 'reject-invalid'); }
  catch (error) {
    if (error instanceof BodyTooLarge) return undefined;
    throw error;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return undefined; }
}

function parseDecision(text: string): HumanDecision | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'decision') return undefined;
  const decision = (value as { decision: unknown }).decision;
  return decision === 'allow' || decision === 'block' ? decision : undefined;
}

function secure(headers: Headers, nonce: string): void {
  headers.set('cache-control', 'no-store');
  headers.set('x-frame-options', 'DENY');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'no-referrer');
  headers.set('cross-origin-opener-policy', 'same-origin');
  headers.set('cross-origin-resource-policy', 'same-origin');
  headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('content-security-policy', [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "img-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '));
}

function json(context: Context, status: 200 | 400 | 401 | 403 | 404 | 413 | 415 | 500, body: unknown): Response {
  return context.json(body, status);
}

/**
 * Local approval UI/API. All subject fields are agent-derived and untrusted; the
 * page renders them with textContent only. The UI is assumed to be reachable only
 * by its operator. The token (required by default) is the credential that keeps
 * other local processes, including gated agents, from deciding approvals; headers
 * and CSRF checks are defense in depth, not a multi-user authorization model. Action content is never logged.
 */
export function createApprovalApp(broker: ApprovalBroker, config: ApprovalConfig) {
  const app = new Hono<{ Variables: { nonce: string } }>();
  const expected = config.token === undefined ? undefined : digest(config.token);

  app.use('*', async (context, next) => {
    const nonce = randomBytes(18).toString('base64');
    context.set('nonce', nonce);
    if (expected === undefined && !hostAllowed(context.req.header('host'), config.host)) {
      const response = json(context, 403, { error: 'forbidden_host' });
      secure(response.headers, nonce);
      return response;
    }
    await next();
    secure(context.res.headers, nonce);
  });
  app.onError((_error, context) => json(context, 500, { error: 'internal_error' }));
  app.notFound((context) => json(context, 404, { error: 'not_found' }));

  app.use('/api/*', async (context, next) => {
    if (expected !== undefined && !tokenMatches(context.req.header('authorization'), expected)) {
      return json(context, 401, { error: 'unauthorized' });
    }
    // Browsers attach Sec-Fetch-Site/Origin; reject any cross-site caller.
    const site = context.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return json(context, 403, { error: 'cross_site' });
    const origin = context.req.header('origin');
    if (origin !== undefined && !originMatches(origin, context.req.header('host'))) return json(context, 403, { error: 'cross_origin' });
    await next();
  });

  app.get('/', (context) => {
    return context.html(page(context.get('nonce')));
  });

  app.get('/api/pending', (context) => json(context, 200, { pending: broker.list(), recent: broker.recent(), now: Date.now() }));

  app.post('/api/approvals/:id', async (context) => {
    const mediaType = context.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    // A non-simple content type forces a CORS preflight, blocking cross-site form posts.
    if (mediaType !== 'application/json') {
      await context.req.raw.body?.cancel().catch(() => undefined);
      return json(context, 415, { error: 'unsupported_media_type' });
    }
    const text = await boundedText(context.req.raw, MAX_DECISION_BODY_BYTES);
    if (text === undefined) return json(context, 413, { error: 'invalid_body' });
    const decision = parseDecision(text);
    if (decision === undefined) return json(context, 400, { error: 'invalid_body' });
    const id = context.req.param('id');
    if (!ID_PATTERN.test(id) || !broker.decide(id, decision)) return json(context, 404, { error: 'not_found' });
    return json(context, 200, { ok: true });
  });

  return app;
}

// Keep all subject data in the authenticated API. Only a server-generated Base64
// nonce enters this static template, which is also shipped beside the CLI bundle.
let template: string | undefined;
function page(nonce: string): string {
  template ??= readFileSync(new URL('./page.html', import.meta.url), 'utf8').trimEnd();
  return template.replaceAll('{{nonce}}', nonce);
}
