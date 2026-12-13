import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { resolvePolicy } from '../policy/effective.js';
import type { EvaluationOptions } from './plan.js';
import type { Fingerprints } from './schema.js';

/** Canonical content identity includes regex source/flags, not empty JSON objects. */
export function fingerprint(value: unknown): string {
  function canonical(input: unknown): unknown {
    if (input instanceof RegExp) return { source: input.source, flags: input.flags };
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === 'object') return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)).map(([key, member]) => [key, canonical(member)]));
    return input;
  }
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

/** The architecture test verifies coverage of the evaluator's transitive imports. */
export const ENGINE_DIRECTORIES = Object.freeze([
  'approval', 'audit', 'config', 'decision', 'domain', 'eval', 'gate', 'http', 'policy',
]);

/** Sources in development; the actual executable bundle in installed builds. */
export async function engineFingerprint(): Promise<string> {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const sources: [string, string][] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of (await readdir(join(root, directory), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = join(directory, entry.name);
      if (entry.isDirectory()) await visit(relative);
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.js')) sources.push([relative, await readFile(join(root, relative), 'utf8')]);
    }
  }
  if (import.meta.url.endsWith('.ts')) {
    for (const directory of ENGINE_DIRECTORIES) await visit(directory);
    return fingerprint(sources);
  }
  return fingerprint(await readFile(fileURLToPath(import.meta.url), 'utf8'));
}

export function evaluationFingerprints(options: EvaluationOptions): Fingerprints {
  const policy = options.policy ?? resolvePolicy(options.config?.policy);
  const config = options.config;
  return {
    corpus: fingerprint(options.rows), templates: fingerprint(options.templates), policy: fingerprint(policy),
    overrides: fingerprint(config?.policy ?? options.rulesConfiguration ?? {}),
    // Identity hashes complete effective values; only the whole digest escapes.
    config: fingerprint({ configured: config ?? options.rulesConfiguration ?? { defaults: true }, normalization_routes: options.normalizationRoutes, effective_mode: 'enforce', rules_only: options.rulesOnly }),
    chain: fingerprint(config ? { providers: config.decision.providers, chain: config.decision.chain, second_stage: config.decision.second_stage ?? null } : { unavailable: true }),
    engine: options.engine,
  };
}
