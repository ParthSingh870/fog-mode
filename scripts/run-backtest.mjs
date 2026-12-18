import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const isTestMode = process.argv.includes('--test');

function hasBacktestTests(dir) {
  if (!existsSync(dir)) return false;
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (hasBacktestTests(full)) return true;
    } else if (/\.test\.ts$/.test(entry)) {
      return true;
    }
  }
  return false;
}

if (isTestMode) {
  const backtestDir = path.join(root, 'backtest');
  if (!hasBacktestTests(backtestDir)) {
    console.log(
      '[test:backtest] backtest/**/*.test.ts is not available yet (owned by Track F / Nilesh). Skipping cleanly until added.'
    );
    process.exit(0);
  }
  const res = spawnSync('npx', ['vitest', 'run', 'backtest'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  process.exit(res.status ?? 1);
}

const entry = path.join(root, 'backtest', 'run.ts');
if (!existsSync(entry)) {
  console.log(
    '[backtest] backtest/run.ts is not available yet (owned by Track F / Nilesh). Once created, "npm run backtest" will execute it.'
  );
  process.exit(0);
}

const passthrough = process.argv.slice(2);
const res = spawnSync('npx', ['tsx', entry, ...passthrough], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
process.exit(res.status ?? 1);
