import { writeHistorical } from './historical';

try {
  const args = process.argv.slice(2);
  const options = new Map<string, string>();
  while (args.length) {
    const key = args.shift()!;
    const value = key === '--reconstruct' ? 'yes' : args.shift();
    if (!['--input', '--output', '--profiles', '--reconstruct'].includes(key) ||
        options.has(key) || !value || value.startsWith('--')) throw new Error();
    options.set(key, value);
  }
  const input = options.get('--input');
  const output = options.get('--output');
  if (!input || !output) throw new Error();
  const report = writeHistorical(input, output, options.get('--profiles'), options.has('--reconstruct'));
  console.log('Private reports written. Review exclusions before interpretation. Do not publish.');
  if (!report.acceptedPairs) {
    console.error('No eligible pairs. See the private reports.');
    process.exitCode = 2;
  }
} catch {
  console.error('Historical run refused. Check local paths, new output directory, collector v1 manifest and profile names. See docs/backtesting.md.');
  process.exitCode = 1;
}
