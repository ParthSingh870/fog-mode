import { replay } from '../../src/replay/engine';
import { cases } from './cases';
import { decisionMetrics } from './decisionMetrics';
import { backtest, type Experiment } from './evaluate';
import { category, type Notice } from './notifications';
import { trial } from './urgency';
import { stressCases } from './urgencyCases';

const first = (events: Notice[]) => events.find(e => category(e) === 'actionable')?.at;

export function compare(experiments: Experiment[]) {
  const base = backtest(experiments);
  const runs = base.rows.map(row => {
    const scenario = experiments.find(e => e.scenario.id === row.scenario)!.scenario;
    const frames = replay(scenario, row.passenger, { now: () => row.cutoff });
    const combined = trial(frames, { urgency: 'full-transfer', spaceReminders: true });
    const notices = {
      immediate: row.decisions.fogMode, phase4: row.decisions.policy,
      spacing: trial(frames, { spaceReminders: true }).events,
      beforeOnly: trial(frames, { urgency: 'before' }).events,
      urgency: trial(frames, { urgency: 'full-transfer' }).events,
      combined: combined.events,
    };
    return { row, notices, changes: combined.trace.filter(t => t.change) };
  });
  const matched = runs.filter(r => r.row.feasible === false && Object.values(r.notices).every(first));
  type Strategy = keyof typeof runs[number]['notices'];
  const strategies = Object.keys(runs[0]!.notices) as Strategy[];
  const metrics = strategies.map(strategy => {
    // Reuse the published scorer's policy slot. Its four-way matched set is NOT this study's cohort.
    const score = (subset: typeof runs) => decisionMetrics(subset.map(({ row, notices }) => ({
      ...row, decisions: { ...row.decisions, policy: notices[strategy] },
    }))).metrics.find(m => m.strategy === 'policy')!;
    const m = score(runs);
    const paired = matched.length ? score(matched) : null;
    const reminders = runs.flatMap(r => r.notices[strategy]).filter(e => e.kind === 'REMINDER').length;
    const relapses = runs.filter(({ notices }) => {
      const events = notices[strategy];
      const recovery = events.findIndex(e => category(e) === 'recovery');
      return recovery >= 0 && first(events.slice(recovery + 1));
    }).length;
    return { strategy, missed: m.missed, ample: m.ampleRuns, needless: m.needlessWarned,
      feasibleWarned: m.feasibleWarned, total: m.total, actionable: m.actionable, repeated: m.repeated,
      watch: m.watch, outages: m.unknown, recoveries: m.recoveries, churn: m.churn, reminders, relapses,
      delay: m.delay, arrival: m.arrival, departure: m.departure,
      matchedArrival: paired?.arrival ?? null, matchedDeparture: paired?.departure ?? null };
  });
  return {
    label: base.label, scenarios: base.scenarios, runs: runs.length, infeasible: base.infeasible,
    feasible: base.feasible, excluded: base.excluded, checks: base.framesPerMethod,
    unknown: base.metrics.find(m => m.method === 'fogMode')!.unknown, metrics,
    audit: runs.map(({ row, notices, changes }) => ({
      scenario: row.scenario, profile: row.passenger.profilePreset, feasible: row.feasible,
      cutoff: row.cutoff, detection: first(notices.immediate) ?? null, phase4: first(notices.phase4) ?? null,
      combined: first(notices.combined) ?? null, changes,
    })),
  };
}

export function study() {
  return { original: compare(cases()), stress: compare(stressCases()) };
}
