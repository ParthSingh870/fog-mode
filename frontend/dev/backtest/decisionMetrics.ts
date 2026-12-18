import { category, strategies, warningLevels, type Check, type Notice, type Strategy } from './notifications';

interface Run {
  scenario: string;
  passenger: { profilePreset: string };
  required: number;
  feasible: boolean | null;
  outcome: { arrival: string; departure: string } | null;
  timeline: Check[];
  decisions: Record<Strategy, Notice[]>;
}

const minutes = (end: string, start: string) => (Date.parse(end) - Date.parse(start)) / 60_000;

function mean(values: (number | null)[]) {
  const valid = values.filter((v): v is number => v !== null);
  return { n: valid.length, minutes: valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null };
}

function measure(run: Run, strategy: Strategy) {
  const events = run.decisions[strategy];
  const warnings = events.filter(e => category(e) === 'actionable');
  const first = warnings[0]?.at;
  const detected = run.timeline.find(t => warningLevels.includes(t[strategy === 'policy' ? 'fogMode' : strategy]))?.at;
  const sequence = events.map(category).filter(c => c === 'actionable' || c === 'recovery');
  const ending = run.feasible === false ? run.outcome : null;
  return {
    total: events.length, actionable: warnings.length,
    repeated: warnings.length - new Set(warnings.map(e => e.level)).size,
    recoveries: events.filter(e => category(e) === 'recovery').length,
    watch: events.filter(e => category(e) === 'watch').length,
    unknown: events.filter(e => category(e) === 'unknown').length,
    churn: sequence.filter((c, i) => i > 0 && sequence[i - 1] !== c).length,
    first, detected, delay: first && detected ? minutes(first, detected) : null,
    arrival: first && ending ? minutes(ending.arrival, first) : null,
    departure: first && ending ? minutes(ending.departure, first) : null,
  };
}

export function decisionMetrics(rows: Run[]) {
  const ample = rows.map(row => row.outcome !== null &&
    minutes(row.outcome.departure, row.outcome.arrival) - row.required >= 10);
  const matched = rows.filter(row => row.feasible === false &&
    strategies.every(s => row.decisions[s].some(e => category(e) === 'actionable')));
  const metrics = strategies.map(strategy => {
    const runs = rows.map(row => measure(row, strategy));
    const paired = matched.map(row => measure(row, strategy));
    const sum = (key: 'total' | 'actionable' | 'repeated' | 'recoveries' | 'watch' | 'unknown' | 'churn') =>
      runs.reduce((acc, run) => acc + run[key], 0);
    return {
      strategy, total: sum('total'), actionable: sum('actionable'), repeated: sum('repeated'),
      decisionsPerJourney: sum('total') / rows.length,
      ampleRuns: ample.filter(Boolean).length,
      needlessWarned: runs.filter((r, i) => ample[i] && r.first).length,
      watch: sum('watch'), unknown: sum('unknown'), recoveries: sum('recoveries'), churn: sum('churn'),
      missed: runs.filter((r, i) => rows[i]!.feasible === false && !r.first).length,
      feasibleWarned: runs.filter((r, i) => rows[i]!.feasible === true && r.first).length,
      feasibleDecisions: runs.reduce((n, r, i) => n + (rows[i]!.feasible === true ? r.total : 0), 0),
      detections: runs.filter(r => r.detected).length,
      delay: mean(runs.map(r => r.delay)), arrival: mean(runs.map(r => r.arrival)),
      departure: mean(runs.map(r => r.departure)),
      matchedArrival: mean(paired.map(r => r.arrival)), matchedDeparture: mean(paired.map(r => r.departure)),
    };
  });
  const infeasible = rows.filter(row => row.feasible === false).map(row => {
    const actual = measure(row, 'policy');
    return {
      scenario: row.scenario, profile: row.passenger.profilePreset, required: row.required,
      detectedAt: actual.detected ?? null, firstAt: actual.first ?? null, delay: actual.delay,
      matched: matched.includes(row),
    };
  });
  return { metrics, infeasible };
}
