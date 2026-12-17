import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

async function main() {
  const outDir = path.resolve(process.cwd(), 'dist/lambdas');
  mkdirSync(outDir, { recursive: true });

  await build({
    entryPoints: ['backend/handlers/api.ts'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    outfile: path.join(outDir, 'api.js'),
    sourcemap: true,
  });

  console.log('Built Lambda bundle: dist/lambdas/api.js');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
