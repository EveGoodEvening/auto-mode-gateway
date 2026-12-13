import { readFileSync, readdirSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ENGINE_DIRECTORIES } from '../../src/eval/fingerprints.js';

type Graph = Map<string, Set<string>>;

/** Include type imports, re-exports and literal dynamic imports. The source
 * uses NodeNext .js specifiers for TypeScript files. */
function dependenciesOf(file: string, source: string): Set<string> {
  const targets = new Set<string>();
  for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
    if (!fileName.startsWith('.') || fileName.endsWith('.json')) continue;
    targets.add(posix.join(posix.dirname(file), fileName).replace(/\.js$/, '.ts'));
  }
  return targets;
}

function dependencies(): Graph {
  const root = fileURLToPath(new URL('../../src/', import.meta.url));
  const graph: Graph = new Map();
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    const path = file.split(sep).join('/');
    graph.set(path, dependenciesOf(path, readFileSync(join(root, file), 'utf8')));
  }
  return graph;
}

function layer(path: string) { return path.split('/')[0]!; }

function layers(graph: Graph): Graph {
  const result: Graph = new Map();
  for (const [file, imports] of graph) {
    const from = layer(file);
    const targets = result.get(from) ?? new Set<string>();
    for (const target of imports) if (from !== layer(target)) targets.add(layer(target));
    result.set(from, targets);
  }
  return result;
}

function cycles(graph: Graph): string[] {
  const visited = new Set<string>();
  const path: string[] = [];
  const found: string[] = [];
  function visit(file: string) {
    const position = path.indexOf(file);
    if (position !== -1) {
      found.push([...path.slice(position), file].join(' -> '));
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    path.push(file);
    for (const target of graph.get(file) ?? []) visit(target);
    path.pop();
  }
  for (const file of graph.keys()) visit(file);
  return found;
}

const files = dependencies();
const modules = layers(files);

describe('source dependency boundaries', () => {
  it('recognizes type imports, re-exports and literal dynamic imports in cycles', () => {
    const targets = dependenciesOf('api/index.ts', [
      "import type { Request } from '../domain/request.js';",
      "export { handle } from './handler.js';",
      "const extra = import('./optional.js');",
    ].join('\n'));
    expect(targets).toEqual(new Set(['domain/request.ts', 'api/handler.ts', 'api/optional.ts']));
    const graph = new Map([['api/index.ts', targets], ['api/handler.ts', new Set(['api/index.ts'])]]);
    expect(cycles(graph)).toEqual(['api/index.ts -> api/handler.ts -> api/index.ts']);
  });

  it('resolves internal imports and prevents cycles between files and layers', () => {
    for (const [file, targets] of files) {
      for (const target of targets) expect(files.has(target), file + ' -> ' + target).toBe(true);
    }
    expect(cycles(files)).toEqual([]);
    expect(cycles(modules)).toEqual([]);
  });

  it('fingerprints all transitive evaluator dependencies in development', () => {
    const dependencies = new Set(['eval/runner.ts']);
    for (const file of dependencies) {
      expect(files.has(file), file).toBe(true);
      for (const target of files.get(file)!) dependencies.add(target);
    }
    const missing = [...dependencies].filter(file => !ENGINE_DIRECTORIES.includes(layer(file)));
    expect(missing).toEqual([]);
  });

  it('keeps domain contracts, policy and the two transport boundaries independent', () => {
    const allowed: Record<string, string[]> = {
      domain: [],
      policy: ['domain'],
      http: ['domain'],
      config: ['domain', 'policy'],
      decision: ['domain', 'config', 'policy', 'http'],
      protocols: ['domain', 'config', 'http'],
      gate: ['domain', 'config', 'policy', 'decision', 'audit', 'approval'],
    };
    for (const [name, permitted] of Object.entries(allowed)) {
      expect(modules.has(name), name).toBe(true);
      expect([...modules.get(name)!].filter(target => !permitted.includes(target)), name).toEqual([]);
    }
    for (const [file, imports] of files) {
      if (layer(file) === 'gate') expect(imports, file).not.toContain('approval/web.ts');
    }
  });

  it('keeps shared protocol code and sibling adapters independent of adapter internals', () => {
    const violations: string[] = [];
    for (const [file, imports] of files) {
      if (layer(file) !== 'protocols') continue;
      for (const target of imports) {
        const [root, folder, nested] = target.split('/');
        if (root === 'protocols' && nested && folder !== file.split('/')[1]) violations.push(file + ' -> ' + target);
      }
    }
    expect(violations).toEqual([]);
  });
});
