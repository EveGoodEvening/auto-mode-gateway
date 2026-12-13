import type { Socket } from 'node:net';
import { serve } from '@hono/node-server';
import type { DestinationStream, Logger } from 'pino';
import { ApprovalBroker } from '../approval/broker.js';
import { createApprovalApp } from '../approval/web.js';
import type { Config } from '../config/schema.js';
import { createLogger } from '../util/log.js';
import { createApp } from './app.js';

export interface RunServerOptions {
  /** Aborting runs the same bounded shutdown as SIGINT/SIGTERM. */
  signal?: AbortSignal;
  /** Shared broker to use instead of a fresh one; consulted only when enabled in enforce. */
  approvals?: ApprovalBroker;
  /** Startup/shutdown log sink; defaults to stderr. */
  logDestination?: DestinationStream;
}

function approvalUrl(host: string, port: number): string {
  return `http://${host.includes(':') ? `[${host}]` : host}:${port}/`;
}

/** Both listeners have identical socket ownership, including shutdown during startup. */
function listen(options: Parameters<typeof serve>[0], ready: () => void, failed: () => void) {
  const sockets = new Set<Socket>();
  const closed = Promise.withResolvers<void>();
  let closing = false;
  const server = serve(options);
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.once('listening', () => {
    if (closing) server.close();
    else ready();
  });
  server.once('close', () => closed.resolve());
  server.once('error', () => {
    if (!server.listening) closed.resolve();
    failed();
  });
  return {
    closed: closed.promise,
    close() {
      if (closing) return;
      closing = true;
      if (server.listening) server.close();
    },
    destroySockets() {
      for (const socket of sockets) socket.destroy();
    },
  };
}

function announceApprovals(logger: Logger, human: Config['human_approval']): void {
  // Operators append the token fragment themselves. Never put it in a log.
  logger.info({ url: approvalUrl(human.host, human.port) }, 'Approval UI listening');
  if (human.token === undefined) {
    logger.warn('Approval UI has no token (require_token: false): any local process, including gated agents, can approve held actions');
  }
}

async function flushAudit(app: ReturnType<typeof createApp>): Promise<void> {
  const expired = Promise.withResolvers<void>();
  const deadline = setTimeout(expired.resolve, 5_000);
  try { await Promise.race([app.flushAudit(), expired.promise]); }
  finally { clearTimeout(deadline); }
}

/** One broker connects the gate and approval UI. Stop approvals before draining the gateway. */
export async function runServer(config: Config, options: RunServerOptions = {}): Promise<void> {
  const logger = createLogger(config, options.logDestination);
  const human = config.human_approval;
  const approvals = human.enabled && config.gate.mode === 'enforce'
    ? options.approvals ?? new ApprovalBroker({ timeout_ms: human.timeout_ms, max_pending: human.max_pending })
    : undefined;
  if (human.enabled && !approvals) logger.warn('Human approval is disabled in shadow mode');
  const app = createApp(config, { approvals });
  let closing = false;
  let failure: Error | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let ui: ReturnType<typeof listen> | undefined;
  const gateway = listen({
    fetch: app.fetch, hostname: config.listen.host, port: config.listen.port,
  }, () => {
    if (config.gate.mode === 'shadow') logger.warn('Shadow mode records hypothetical decisions without blocking tools');
    logger.info('Server listening');
  }, () => fail('Unable to serve configured listener'));

  function shutdown(): void {
    if (closing) return;
    closing = true;
    if (!failure) logger.info('Server stopping');
    approvals?.close();
    ui?.close();
    ui?.destroySockets();
    gateway.close();
    // Bound graceful draining even for an indefinitely open SSE peer.
    deadline = setTimeout(gateway.destroySockets, 10_000);
    deadline.unref();
  }

  function fail(message: string): void {
    if (!closing) failure = new Error(message);
    shutdown();
    gateway.destroySockets();
  }

  try {
    if (approvals) {
      const approvalApp = createApprovalApp(approvals, human);
      ui = listen({
        fetch: approvalApp.fetch, hostname: human.host, port: human.port,
      }, () => announceApprovals(logger, human), () => fail('Unable to serve configured approval listener'));
    }
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    if (options.signal?.aborted) shutdown();
    else options.signal?.addEventListener('abort', shutdown, { once: true });
    await gateway.closed;
    shutdown();
    await ui?.closed;
    if (failure) throw failure;
    await flushAudit(app);
  } finally {
    shutdown();
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    options.signal?.removeEventListener('abort', shutdown);
    clearTimeout(deadline);
  }
}
