import { mkdir, writeFile } from 'node:fs/promises';
import { cases } from './cases';
import { backtest } from './evaluate';
import { markdown } from './report';

const result = backtest(cases());
const folder = new URL('../../backtest/', import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL('results.json', folder), JSON.stringify(result, null, 2) + '\n');
await writeFile(new URL('results.md', folder), markdown(result));
console.log(markdown(result).split('## Observation')[0]);
