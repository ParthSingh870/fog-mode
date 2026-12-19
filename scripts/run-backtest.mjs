import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const isTestMode = process.argv.includes('--test');

const frontendDir = path.join(root, 'frontend');

const REQUIRED_BACKTEST_TESTS = [
  'tests/backtest.test.ts',
  'tests/policy-backtest.test.ts',
  'tests/urgency.test.ts',
  'tests/historical.test.ts',
  'tests/stations.test.ts',
];

if (isTestMode) {
  const resolvedPaths = REQUIRED_BACKTEST_TESTS.map((relPath) => ({
    relPath: path.posix.join('frontend', relPath),
    argPath: relPath,
    fullPath: path.resolve(frontendDir, relPath),
  }));
  const missing = resolvedPaths.filter((entry) => !existsSync(entry.fullPath));
  if (missing.length > 0) {
    console.error(
      `[test:backtest] Missing required backtest suite file(s): ${missing
        .map((m) => m.relPath)
        .join(', ')}`
    );
    process.exit(1);
  }

  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--test', ...resolvedPaths.map((entry) => entry.fullPath)],
    {
      // Run from frontend/ so tsx loads frontend/tsconfig.json ("jsx": "react-jsx") for TSX tests.
      cwd: frontendDir,
      stdio: 'inherit',
    }
  );
  if (res.error) {
    console.error(res.error);
    process.exit(1);
  }
  if (res.signal) {
    console.error(`[test:backtest] Terminated by signal ${res.signal}`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}

const entry = path.join(root, 'backtest', 'run.ts');
if (!existsSync(entry)) {
  console.error('[backtest] backtest/run.ts not found.');
  process.exit(1);
}

const passthrough = process.argv.slice(2);
const res = spawnSync(
  process.execPath,
  ['--import', 'tsx', entry, ...passthrough],
  {
    cwd: root,
    stdio: 'inherit',
  }
);
if (res.error) {
  console.error(res.error);
  process.exit(1);
}
process.exit(res.status ?? 1);
