import type { backtest } from './evaluate';

export function markdown(result: ReturnType<typeof backtest>) {
  const r = result;
  const names = { naive: 'First train only', marginOnly: 'Both, raw margin', fogMode: 'Fog Mode' };
  const unique = new Map(r.rows.map(row => [row.scenario, row]));
  const missed = r.rows.filter(row => row.feasible === false &&
    !row.timeline.some(check => r.warningLevels.includes(check.fogMode)));
  return [
    '# SIMULATED · Fog Mode connection backtest',
    '',
    '**Synthetic stress cases, not real-world accuracy or proof of boarding.**',
    '',
    r.scenarios + ' scenarios × ' + r.profiles + ' profiles = ' + r.combinations + ' runs. ' +
      r.feasible + ' feasible, ' + r.infeasible + ' infeasible. Excluded from outcome metrics: ' +
      r.excluded + ' runs (' + r.excludedScenarios.length + ' scenario: ' + r.excludedScenarios.join(', ') + ').',
    '',
    '| Method | Missed / infeasible | Ever warned / feasible | Warning at cutoff / feasible | Mean first lead, min (n) | State changes / pairs | UNKNOWN / checks |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...r.metrics.map(m => [
      '| ' + names[m.method], m.missed + '/' + r.infeasible, m.unnecessary + '/' + r.feasible,
      m.stillWarningFeasible + '/' + r.feasible,
      (m.meanLeadMinutes?.toFixed(2) ?? 'N/A') + ' (' + m.leadSamples + ')',
      m.transitions + '/' + r.adjacentPairs, m.unknown + '/' + r.framesPerMethod + ' |',
    ].join(' | ')),
    '',
    'Phase 4 alert policy exists but was **not evaluated**. Notification count and alert churn are unavailable. These are risk levels, not delivery decisions.',
    '',
    '## Infeasible runs without a Fog Mode risk warning',
    '',
    ...missed.map(row => '- ' + row.scenario + ' / ' + row.passenger.profilePreset +
      ' (' + row.required + ' min): ' + row.timeline.map(check => check.fogMode).join(' → ')),
    '',
    'The profiles branch receives the 16:53 estimate again at 16:55 (cached). At the 17:05 cutoff it is 12 minutes old, within the 15-minute freshness limit. The predicted 17:44 departure gives a 54-minute gap from 16:50. After the 3-minute buffer, family and senior have 21 and 16 minutes of margin. Both are WATCH, not warnings by this definition. The separate held-out 17:19 departure leaves only 29 minutes.',
    '',
    'The infeasible branch ends at 17:10, before the held-out 17:13 departure. The full interactive lifecycle continues on a different path; its later recovery estimates are not observations in this experiment.',
    '',
    '## Observation windows and held-out endings',
    '',
    '17 December 2026, IST. Each row is repeated for every profile. Times below are simulated.',
    '',
    '| Scenario | First check | Inclusive cutoff | Checks per profile | Final arrival | Final departure |',
    '|---|---:|---:|---:|---:|---:|',
    ...[...unique.values()].map(row => [
      '| ' + row.scenario, new Date(Date.parse(row.timeline[0]!.at) + 330 * 60000).toISOString().slice(11, 16),
      row.cutoff.slice(11, 16), row.timeline.length, row.outcome?.arrival.slice(11, 16) ?? '—',
      (row.outcome?.departure.slice(11, 16) ?? '—') + ' |',
    ].join(' | ')),
    '',
    '## Method and limitations',
    '',
    '- From the frontend directory run `npm.cmd run backtest`. [JSON](./results.json) contains the inputs to scoring, per-check levels and unrounded aggregates. Scenario definitions: [cases](../dev/backtest/cases.ts) and [replay inputs](../dev/replayScenarios.ts).',
    '- Profiles: ' + r.rows.slice(0, r.profiles).map(row => row.passenger.profilePreset + ' (' + row.required + ' min)').join(', ') + '. No profile weighting or tuning.',
    '- Each method sees the same replay prefix at each distinct receipt, clock tick and fixed cutoff. Simultaneous receipts are batched. No extrapolation beyond cutoff. Ending times are authored separately and used only for scoring. A final forecast is never an outcome.',
    '- Feasible means final departure minus final arrival ≥ required transfer time. It does not establish boarding. Missing endings exclude a run from feasibility, warnings and lead, not from state or UNKNOWN counts.',
    '- All methods flag ' + r.warningLevels.join(', ') + '. SAFE and WATCH are non-warning; UNKNOWN is separate. First-train uses A estimate vs B timetable. Raw margin uses A and B updates in the same shared classifier. Both omit uncertainty and stale-data gates. Fog Mode uses the shared evaluator, including freshness, uncertainty and post-arrival rules.',
    '- Missed: infeasible runs without any warning, including abstentions. Unnecessary in hindsight: feasible runs with any warning, once per run even if later cleared. The cutoff column shows how many feasible runs still warn at the last check. A warning can be reasonable given earlier evidence.',
    '- Lead: mean minutes from first warning to final B departure among warned infeasible runs only. This is not usable walking time. Different methods can warn on different subsets; compare sample counts.',
    '- Changes count adjacent switches among warning, non-warning and UNKNOWN within each run, not severity changes inside a group or notifications. UNKNOWN counts individual checks. Longer traces contribute more checks.',
    '- Profiles share observations, and some synthetic paths share prefixes. The twins deliberately have identical forecasts and different endings. These correlated cases demonstrate trade-offs, not a representative sample. One-check runs have no transition opportunities.',
    '',
  ].join('\n');
}
