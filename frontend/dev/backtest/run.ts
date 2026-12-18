import { mkdir, writeFile } from 'node:fs/promises';
import { cases } from './cases';
import { backtest } from './evaluate';
import { markdown } from './report';
import { lifecycle } from './lifecycle';

const result = { ...backtest(cases()), lifecycle: lifecycle() };
const folder = new URL('../../backtest/', import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL('results.json', folder), JSON.stringify(result, null, 2) + '\n');
const report = markdown(result);
await writeFile(new URL('results.md', folder), report);
console.log(report.split('## Observation')[0]);
