import type { HttpBindings } from '@hono/node-server';
import { Hono } from 'hono';

import type { ApprovalBroker } from '../approval/broker.js';
import { createAuditLogger } from '../audit/logger.js';
import type { Config } from '../config/schema.js';
import { createGate } from '../gate/decide.js';
import { BodyTooLarge, boundedBody } from '../http/request-body.js';
import { resolvePolicy } from '../policy/effective.js';
import { clientAddressForLog, createLogger } from '../util/log.js';
import { authenticate } from './auth.js';
import { errorResponse } from './errors.js';
import { createGenerationHandler } from './generation.js';
import { createRequestPlanner } from './plan.js';
import { resolveRoute } from './router.js';
import { createStatus } from './status.js';
import { disconnectController, safeResponseBody } from './transport.js';
import { forwardUpstream } from './upstream.js';

export interface AppOptions {
  /** Shared human-approval queue; the approval UI listener decides on the same instance. */
  approvals?: ApprovalBroker;
}

/** One gateway owns the policy, session isolation, gate, audit queue and shadow work. */
export function createApp(config: Config, options: AppOptions = {}) {
  const app = new Hono<{ Bindings: HttpBindings }>();
  const policy = resolvePolicy(config.policy);
  const audit = createAuditLogger(config, { policy });
  const gate = createGate(config, { policy, audit: audit.append, approvals: options.approvals });
  const planRequest = createRequestPlanner(config, audit);
  const generations = createGenerationHandler(config, gate, policy, options.approvals !== undefined);
  const status = createStatus(config, gate.stats);
  const logger = createLogger(config);

  app.onError(() => {
    logger.error('Request transport failed');
    return errorResponse(500, 'api_error', 'Request transport failed');
  });
  app.use('*', async (context, next) => {
    await next();
    logger.info({
      method: context.req.method,
      status: context.res.status,
      client_address: clientAddressForLog(context.req.raw.headers, context.env?.incoming?.socket.remoteAddress, config.trust_proxy),
    }, 'Request completed');
    if (context.res.body) context.res = safeResponseBody(context.res, logger, context.env?.outgoing);
  });
  app.get('/healthz', (context) => context.json({ status: 'ok' }));
  app.get('/_amp/status', (context) => status.response(
    context.req.raw.headers,
    context.env?.incoming?.socket.remoteAddress,
  ));
  app.all('*', async (context) => {
    const request = context.req.raw;
    if (!authenticate(request.headers, config.auth)) {
      return errorResponse(401, 'authentication_error', 'Invalid client credentials');
    }
    const url = new URL(request.url);
    const resolved = resolveRoute(config, url.pathname);
    if (!resolved) return errorResponse(404, 'not_found_error', 'No matching upstream route');

    const controller = disconnectController(context.env?.outgoing);
    let body: Uint8Array<ArrayBuffer> | undefined;
    try {
      body = await boundedBody(request, config.limits.request_body_bytes);
    } catch (error) {
      if (error instanceof BodyTooLarge) {
        return errorResponse(413, 'request_too_large', 'Request body exceeds the configured limit');
      }
      throw error;
    }
    const plan = planRequest(request, resolved, url.search, body);
    if (plan.kind === 'reject') return plan.response;
    const { target } = plan;
    const forwarded = new Request(request.url, {
      method: request.method, headers: target.headers, body: target.body,
      signal: AbortSignal.any([request.signal, controller.signal]),
    });
    const response = await forwardUpstream(forwarded, target.upstream, target.pathname, config, {
      signal: controller.signal,
      onError: (httpStatus) => logger.error({ status: httpStatus }, 'Upstream transport failed'),
    });
    if (plan.kind !== 'generation') return response;
    return generations.transform(plan.generation, response, controller, forwarded.signal);
  });
  return Object.assign(app, {
    async flushAudit() {
      // Call after response disposal. Shadow verdicts may enqueue audit later.
      await generations.drain();
      await audit.flush();
    },
  });
}
