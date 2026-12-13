import type { Config } from '../config/schema.js';

type Route = Config['routes'][number];

export interface ResolvedRoute {
  route: Route;
  upstream: Config['upstreams'][string];
  pathname: string;
}

const generationPaths = {
  'anthropic-messages': '/v1/messages',
  'openai-responses': '/v1/responses',
  'openai-chat': '/v1/chat/completions',
} satisfies Record<Route['protocol'], string>;

export function isGenerationRoute(method: string, resolved: ResolvedRoute): boolean {
  return method === 'POST' && resolved.pathname === generationPaths[resolved.route.protocol];
}

function inferProtocol(pathname: string): Route['protocol'] | undefined {
  // Anthropic subpaths such as count_tokens share routing, but are opaque to the tool gate.
  if (pathname.startsWith(generationPaths['anthropic-messages'] + '/')) return 'anthropic-messages';
  return (Object.keys(generationPaths) as Route['protocol'][]).find(protocol => generationPaths[protocol] === pathname);
}

/** Explicit segment prefixes take precedence over prefix-free protocol inference. */
export function resolveRoute(config: Config, pathname: string): ResolvedRoute | undefined {
  let route: Route | undefined;
  for (const candidate of config.routes) {
    const matches = candidate.prefix === '/' || pathname === candidate.prefix
      || pathname.startsWith(`${candidate.prefix}/`);
    if (matches && (!route || candidate.prefix.length > route.prefix.length)) route = candidate;
  }
  let upstreamPath = pathname;
  if (route) {
    if (route.prefix !== '/') upstreamPath = pathname.slice(route.prefix.length) || '/';
  } else {
    const protocol = inferProtocol(pathname);
    if (!protocol) return undefined;
    // The config schema rejects different upstreams for the same inferred protocol.
    route = config.routes.find((candidate) => candidate.protocol === protocol);
  }
  if (!route) return undefined;
  const upstream = config.upstreams[route.upstream];
  if (!upstream) return undefined;
  return { route, upstream, pathname: upstreamPath };
}
