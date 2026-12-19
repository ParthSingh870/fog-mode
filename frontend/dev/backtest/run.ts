import { mkdir, writeFile } from 'node:fs/promises';
import { cases } from './cases';
import { backtest } from './evaluate';
import { markdown } from './report';
import { lifecycle } from './lifecycle';
import { applyScheduleConstraint, auditScheduleAdherence } from './scheduleConstrained';
import { stressCases } from './urgencyCases';

const benchmarkCases = cases();
const benchmarkAudit = auditScheduleAdherence(benchmarkCases);
const constrainedBenchmark = applyScheduleConstraint(benchmarkCases);

const stressSuite = stressCases();
const stressAudit = auditScheduleAdherence(stressSuite);
const constrainedStress = applyScheduleConstraint(stressSuite);

const result = {
  ...backtest(benchmarkCases),
  lifecycle: lifecycle(),
  benchmarkAudit,
  scheduleConstrained: {
    rule: constrainedBenchmark.rule,
    reference: constrainedBenchmark.reference,
    transformations: constrainedBenchmark.transformations,
    audit: auditScheduleAdherence(constrainedBenchmark.experiments),
    results: backtest(constrainedBenchmark.experiments),
  },
  stress: backtest(stressSuite),
  stressAudit,
  stressScheduleConstrained: {
    rule: constrainedStress.rule,
    reference: constrainedStress.reference,
    transformations: constrainedStress.transformations,
    audit: auditScheduleAdherence(constrainedStress.experiments),
    results: backtest(constrainedStress.experiments),
  },
};
const folder = new URL('../../backtest/', import.meta.url);
await mkdir(folder, { recursive: true });
await writeFile(new URL('results.json', folder), JSON.stringify(result, null, 2) + '\n');
const report = markdown(result);
await writeFile(new URL('results.md', folder), report);
console.log(report.split('## Observation')[0]);
