import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const SHARED_ROOT = path.resolve(process.cwd(), 'shared');
const BACKEND_ROOT = path.resolve(process.cwd(), 'backend');
const NODE_BUILTINS = new Set<string>(
  builtinModules.flatMap((m) => [m, m.replace(/^node:/, '')])
);

function collectSharedProductionFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      results.push(...collectSharedProductionFiles(full));
      continue;
    }
    if (!/\.(ts|tsx|mts)$/.test(entry)) continue;
    if (/\.(test|spec)\.(ts|tsx|mts)$/.test(entry)) continue;
    results.push(full);
  }
  return results;
}

function extractModuleSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const rx of patterns) {
    let match: RegExpExecArray | null;
    while ((match = rx.exec(source)) !== null) {
      if (match[1]) specifiers.push(match[1]);
    }
  }
  return specifiers;
}

describe('shared/** browser compatibility boundary', () => {
  it('forbids Node built-ins, AWS SDK imports, and backend/** imports in all shared/** production files', () => {
    const files = collectSharedProductionFiles(SHARED_ROOT);
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      const specifiers = extractModuleSpecifiers(content);
      const relFile = path.relative(process.cwd(), filePath).replace(/\\/g, '/');

      for (const spec of specifiers) {
        if (spec.startsWith('node:') || NODE_BUILTINS.has(spec)) {
          violations.push(`${relFile} imports Node built-in "${spec}"`);
          continue;
        }
        if (spec === 'aws-sdk' || spec.startsWith('@aws-sdk/')) {
          violations.push(`${relFile} imports AWS SDK "${spec}"`);
          continue;
        }
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(filePath), spec);
          if (
            resolved === BACKEND_ROOT ||
            resolved.startsWith(`${BACKEND_ROOT}${path.sep}`)
          ) {
            violations.push(`${relFile} imports backend module "${spec}"`);
          }
        } else if (/^backend(\/|$)/.test(spec)) {
          violations.push(`${relFile} imports backend module "${spec}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('bundles shared/engine and shared/types cleanly for browser targets via esbuild', async () => {
    const res = await build({
      entryPoints: [
        path.join(SHARED_ROOT, 'engine', 'index.ts'),
        path.join(SHARED_ROOT, 'types.ts'),
      ],
      outdir: path.join(process.cwd(), 'dist', 'browser-check'),
      bundle: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      write: false,
    });

    expect(res.errors).toEqual([]);
    expect(res.outputFiles.length).toBeGreaterThanOrEqual(2);
    expect(res.outputFiles[0]!.text.length).toBeGreaterThan(100);
  });
});
