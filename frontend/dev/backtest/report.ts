import type { backtest } from './evaluate';
import { FIXED_BUFFER_MINUTES } from './evaluate';
import type { lifecycle } from './lifecycle';
import type { ScheduleAuditReport, ScheduleTransformation } from './scheduleConstrained';
import { POLICY_CONFIG } from '../../../shared/engine/policyConfig';

type BacktestResult = ReturnType<typeof backtest>;
export interface SensitivitySection {
  rule: string;
  reference: string;
  transformations: ScheduleTransformation[];
  audit: ScheduleAuditReport;
  results: BacktestResult;
}
type Results = BacktestResult & {
  lifecycle?: ReturnType<typeof lifecycle>;
  benchmarkAudit?: ScheduleAuditReport;
  scheduleConstrained?: SensitivitySection;
  stress?: BacktestResult;
  stressAudit?: ScheduleAuditReport;
  stressScheduleConstrained?: SensitivitySection;
};
const ist = (at: string) => new Date(Date.parse(at) + 330 * 60000).toISOString().slice(11, 16);
const average = ({ minutes, n }: { minutes: number | null; n: number }) =>
  (minutes === null ? '—' : minutes.toFixed(2)) + ' (' + n + ')';

const METHOD_NAMES = {
  naive: 'First train only',
  marginOnly: 'Both, raw margin',
  fixedBuffer10: `Both, fixed ${FIXED_BUFFER_MINUTES}-min buffer`,
  fogMode: 'Fog Mode',
  policy: 'Phase 4 policy',
} as const;

function renderSuiteTables(r: BacktestResult) {
  const label = (key: keyof typeof METHOD_NAMES) =>
    METHOD_NAMES[key] + (key === 'policy' ? '' : ' immediate');
  const control = r.policy.metrics.find(m => m.strategy === 'fogMode')!;
  const actual = r.policy.metrics.find(m => m.strategy === 'policy')!;
  const delta = (value: number, reference: number) => {
    const diff = value - reference;
    return (diff > 0 ? '+' : '') + diff + (reference ? ' (' + (100 * diff / reference).toFixed(1) + '%)' : '');
  };
  return [
    r.scenarios + ' scenarios × ' + r.profiles + ' profiles = ' + r.combinations +
      ' correlated runs (NOT ' + r.combinations + ' independent journeys). ' +
      r.feasible + ' feasible, ' + r.infeasible + ' infeasible. Excluded from outcome metrics: ' +
      r.excluded + ' runs' + (r.excludedScenarios.length
        ? ' (' + r.excludedScenarios.length + ' scenario' + (r.excludedScenarios.length === 1 ? '' : 's') +
          ': ' + r.excludedScenarios.join(', ') + ').'
        : '.'),
    '',
    '| Method | Missed / infeasible | Ever warned / feasible | Warning at cutoff / feasible | Mean first lead, min (n) | State changes / pairs | UNKNOWN / checks |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...r.metrics.map(m => [
      '| ' + METHOD_NAMES[m.method], m.missed + '/' + r.infeasible, m.unnecessary + '/' + r.feasible,
      m.stillWarningFeasible + '/' + r.feasible,
      (m.meanLeadMinutes?.toFixed(2) ?? 'N/A') + ' (' + m.leadSamples + ')',
      m.transitions + '/' + r.adjacentPairs, m.unknown + '/' + r.framesPerMethod + ' |',
    ].join(' | ')),
    '',
    'Phase 4 versus immediate Fog Mode: actionable decisions ' + delta(actual.actionable, control.actionable) +
      '; all decisions ' + delta(actual.total, control.total) + '. Lower volume alone is not evidence of better outcomes.',
    '',
    '| Strategy | All | Actionable | Repeat | WATCH | Outage | Recovery | Churn | No actionable / infeasible | Actionable / feasible | All decisions on feasible runs |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...r.policy.metrics.map(m => '| ' + [label(m.strategy), m.total, m.actionable, m.repeated, m.watch,
      m.unknown, m.recoveries, m.churn, m.missed + '/' + r.infeasible,
      m.feasibleWarned + '/' + r.feasible, m.feasibleDecisions].join(' | ') + ' |'),
    '',
    '| Strategy | Needless / ≥10 min spare | All decisions / journey |',
    '|---|---:|---:|',
    ...r.policy.metrics.map(m => '| ' + label(m.strategy) + ' | ' + m.needlessWarned + '/' + m.ampleRuns +
      ' | ' + m.decisionsPerJourney.toFixed(3) + ' |'),
    '',
    '| Strategy | Runs detecting risk | Delay to decision | A arrival lead | B departure lead | Matched A lead | Matched B lead |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...r.policy.metrics.map(m => '| ' + [label(m.strategy), m.detections + '/' + r.combinations,
      average(m.delay), average(m.arrival), average(m.departure), average(m.matchedArrival),
      average(m.matchedDeparture)].join(' | ') + ' |'),
  ];
}

function renderTransformList(transformations: ScheduleTransformation[]) {
  if (!transformations.length) return ['- None.'];
  return transformations.map(t =>
    '- `' + t.scenarioId + '`: actual departure `' + ist(t.originalDeparture) + '` → `' +
    ist(t.correctedDeparture) + '` IST (advertised `' + ist(t.scheduledDeparture) + '`, `+' +
    t.deltaMinutes + ' min`).');
}

export function markdown(result: Results) {
  const r = result;
  if (r.label !== 'SIMULATED') throw new Error('This public report is for simulations only');
  const unique = new Map(r.rows.map(row => [row.scenario, row]));
  const missed = r.rows.filter(row => row.feasible === false &&
    !row.timeline.some(check => r.warningLevels.includes(check.fogMode)));
  return [
    '# SIMULATED · Fog Mode connection backtest',
    '',
    '**Synthetic scenarios, not real-world accuracy or proof of boarding.**',
    '',
    '## Original benchmark (preserved unmodified)',
    '',
    ...renderSuiteTables(r),
    '',
    '### Warning burden notes',
    '',
    r.evaluated + ' runs scored against endings; ' + r.excluded + ' excluded. Needless in hindsight means at least one actionable warning with ≥10 minutes of final spare time. This is a subset of feasible warned runs. All decisions per journey includes non-warning notices and all ' + r.combinations + ' runs. Railway request volume was not measured.',
    '',
    '### Infeasible cases with missing or delayed Phase 4 action (IST)',
    '',
    ...r.policy.infeasible.filter(row => !row.firstAt || row.delay).map(row =>
      '- ' + row.scenario + ' / ' + row.profile + ': ' +
      (!row.detectedAt ? 'no risk detection' : 'detected ' + ist(row.detectedAt) +
        (row.firstAt ? ', decision ' + ist(row.firstAt) + ' (+' + row.delay + ' min)' : ', no actionable decision by cutoff'))),
    '',
    ...(r.scheduleConstrained ? [
      '## Schedule-constrained sensitivity evaluation (GR 4.02 — benchmark)',
      '',
      r.scheduleConstrained.rule + ' Reference: ' + r.scheduleConstrained.reference + '.',
      '',
      'Transformations applied (original benchmark files remain unchanged):',
      '',
      ...renderTransformList(r.scheduleConstrained.transformations),
      '',
      ...renderSuiteTables(r.scheduleConstrained.results),
      '',
    ] : []),
    ...(r.benchmarkAudit ? [
      '### Benchmark GR 4.02 audit breakdown',
      '',
      '- Actual early departures (Category A): ' + r.benchmarkAudit.actualEarlyDepartures.length +
        (r.benchmarkAudit.actualEarlyDepartures.length
          ? ' (' + r.benchmarkAudit.actualEarlyDepartures.map(f => f.scenarioId + ' -' + f.earlyByMinutes + 'm').join(', ') + ')'
          : ''),
      '- Predicted early departures (Category B, retained as robustness inputs): ' +
        r.benchmarkAudit.predictedEarlyDepartures.length,
      '- Observed early departures in inputs: ' + r.benchmarkAudit.observedEarlyDepartures.length,
      '- Early arrivals (Category C, distinct from departures): ' + r.benchmarkAudit.earlyArrivals.length,
      '',
    ] : []),
    ...(r.stress ? [
      '## Separate adversarial stress suite (not pooled with benchmark)',
      '',
      ...renderSuiteTables(r.stress),
      '',
      ...(r.stressScheduleConstrained ? [
        '### Stress suite — schedule-constrained sensitivity (GR 4.02)',
        '',
        ...renderTransformList(r.stressScheduleConstrained.transformations),
        '',
        ...renderSuiteTables(r.stressScheduleConstrained.results),
        '',
      ] : []),
    ] : []),
    '### Decision methodology',
    '',
    '- All five strategies use the same as-of frames and existing risk thresholds (`safeMin=30`, `watchMin=10`, `atRiskMin=0`). Immediate comparators notify on entry into AT_RISK or higher and on a strict increase from the last known severity. WATCH resets entry; UNKNOWN holds prior severity. One recovery on SAFE after an open warning. No periodic repeats or standalone advisories in the comparators.',
    '- The both-train fixed ' + FIXED_BUFFER_MINUTES + '-minute buffer baseline is a predefined comparison assumption (not empirically calibrated). It computes `etdB - etaA - required - ' + FIXED_BUFFER_MINUTES + '` and reuses Fog Mode\'s exact data-validity, freshness, MISSED and overdue-departure gates so fixed vs dynamic buffering is isolated cleanly.',
    '- Phase 4 calls the shared decide function with default settings and fresh state per run. WATCH and AT_RISK confirmation require ' +
      POLICY_CONFIG.watchConfirmationsRequired + ' and ' + POLICY_CONFIG.atRiskConfirmationsRequired +
      ' fresh checks respectively. CRITICAL can be immediate. Decisions are deduplicated by key, not by displayed risk. No ACK in the benchmark.',
    '- All counts include every run unless qualified. Actionable means an AT_RISK, CRITICAL or MISSED warning decision, including reminders, not a WATCH, outage or recovery. Repeat counts each actionable decision at a severity already notified in that run. Churn counts switches between actionable and recovery decisions after omitting advisories/outages. Recovery includes corrections of estimated misses.',
    '- Delay starts at the first actionable risk detection for that strategy and ends at its first actionable decision. Runs without a decision are omitted, never treated as zero delay. Leads are held-out event time minus first actionable decision on warned infeasible runs; negative A lead means after arrival. Matched leads use only infeasible runs warned by all five strategies. Misses and feasible warnings count runs, not messages.',
    '- Assume instant simulated dashboard receipt after each unique decision for subsequent episode feedback, including the earliest critical escalation anchor. This is not a measured delivery. No outbox, Telegram, network, scheduler or persistence. Short windows can end before confirmation. An infeasible run with no actionable decision need not be a policy error.',
    '',
    ...(r.lifecycle ? [
      '### Separate SIMULATED lifecycle stress check · luggage, 16:50–17:17 IST',
      '',
      'Same 12 receipts, outside the benchmark. ACK applies to episode 1 CRITICAL at 17:04 only. No-receipt also has no ACK.',
      '',
      ...(['acknowledged', 'unacknowledged', 'noReceipt'] as const).map(key =>
        '- ' + key + ': ' + r.lifecycle![key].events.map(e => ist(e.at) + ' ' + e.kind + ' ' + e.level).join(' → ')),
      '',
    ] : []),
    '',
    '## Infeasible runs without a Fog Mode risk warning (original benchmark)',
    '',
    ...missed.map(row => '- ' + row.scenario + ' / ' + row.passenger.profilePreset +
      ' (' + row.required + ' min): ' + row.timeline.map(check => check.fogMode).join(' → ')),
    '',
    'The profiles branch receives the 16:53 estimate again at 16:55 (cached). At the 17:05 cutoff it is 12 minutes old, within the 15-minute freshness limit. The predicted 17:44 departure gives a 54-minute gap from 16:50. After the 3-minute buffer, family and senior have 21 and 16 minutes of margin. Both are WATCH, not warnings by this definition. The separate held-out 17:19 departure leaves only 29 minutes.',
    '',
    'The infeasible branch ends at 17:10, before the held-out 17:13 departure. The full interactive lifecycle continues on a different path; its later recovery estimates are not observations in this experiment.',
    '',
    '## Observation windows and held-out endings (original benchmark)',
    '',
    '17 December 2026, IST. Each row is repeated for every profile. Times below are simulated.',
    '',
    '| Scenario | First check | Inclusive cutoff | Checks per profile | Final arrival | Final departure |',
    '|---|---:|---:|---:|---:|---:|',
    ...[...unique.values()].map(row => [
      '| ' + row.scenario, ist(row.timeline[0]!.at),
      row.cutoff.slice(11, 16), row.timeline.length, row.outcome?.arrival.slice(11, 16) ?? '—',
      (row.outcome?.departure.slice(11, 16) ?? '—') + ' |',
    ].join(' | ')),
    '',
    '## Method and limitations',
    '',
    '- From the frontend directory run `npm.cmd run backtest`. [JSON](./results.json) contains the inputs to scoring, per-check levels and unrounded aggregates. Scenario definitions: [cases](../dev/backtest/cases.ts) and [replay inputs](../dev/replayScenarios.ts).',
    '- Profiles: ' + r.rows.slice(0, r.profiles).map(row => row.passenger.profilePreset + ' (' + row.required + ' min)').join(', ') + '. No profile weighting or tuning.',
    '- Each method sees the same replay prefix at each distinct receipt, clock tick and fixed cutoff. Simultaneous receipts are batched. No extrapolation beyond cutoff. Ending times are authored separately and used only for scoring. A final forecast is never an outcome.',
    '- Feasible means final departure minus final arrival ≥ required transfer time. It does not establish boarding. Missing endings exclude a run from outcome and lead metrics, not from decision volume, delay, state or UNKNOWN counts.',
    '- All methods flag ' + r.warningLevels.join(', ') + '. SAFE and WATCH are non-warning; UNKNOWN is separate. First-train uses A estimate vs B timetable. Raw margin uses A and B updates in the same shared classifier. Both omit uncertainty and stale-data gates. Fixed ' + FIXED_BUFFER_MINUTES + '-min buffer matches Fog Mode validity/freshness/MISSED/overdue gates with a constant ' + FIXED_BUFFER_MINUTES + '-min buffer. Fog Mode uses the shared evaluator, including freshness, uncertainty and post-arrival rules.',
    '- Missed: infeasible runs without any warning, including abstentions. Unnecessary in hindsight: feasible runs with any warning, once per run even if later cleared. The cutoff column shows how many feasible runs still warn at the last check. A warning can be reasonable given earlier evidence.',
    '- Lead: mean minutes from first warning to final B departure among warned infeasible runs only. This is not usable walking time. Different methods can warn on different subsets; compare sample counts.',
    '- Changes count adjacent switches among warning, non-warning and UNKNOWN within each run, not severity changes inside a group or notifications. UNKNOWN counts individual checks. Longer traces contribute more checks.',
    '- Profiles share observations, and some synthetic paths share prefixes. The twins deliberately have identical forecasts and different endings. These correlated cases demonstrate trade-offs, not a representative sample. One-check runs have no transition opportunities.',
    '',
  ].join('\n');
}
