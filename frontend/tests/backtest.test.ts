import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cases } from '../dev/backtest/cases';
import { backtest } from '../dev/backtest/evaluate';
import { markdown } from '../dev/backtest/report';
import type { Passenger } from '../src/replay/engine';

const luggage: Passenger[] = [{ profilePreset: 'luggage' }];
const get = (id: string) => cases().find(item => item.scenario.id === id)!;

test('all five presets use every scenario, with deterministic JSON and Markdown', () => {
  const result = backtest(cases());
  const repeat = backtest(cases());
  assert.equal(JSON.stringify(result), JSON.stringify(repeat));
  assert.equal(markdown(result), markdown(repeat));
  assert.match(markdown(result), /SIMULATED/);
  assert.equal(result.combinations, 40);
  assert.equal(result.feasible + result.infeasible + result.excluded, result.combinations);
  assert.deepEqual(result.excludedScenarios, ['stale']);
  assert.equal(result.excluded, 5);
  assert.equal(result.policy.actualDeliveries, null);
  assert.equal(result.policy.metrics.length, 4);
  assert.ok(result.policy.metrics.every(m => m.total === m.actionable + m.watch + m.unknown + m.recoveries));
});

test('changing held-out outcomes changes scoring but cannot affect any method', () => {
  const r = backtest([get('twin-late'), get('twin-on-time')], luggage);
  assert.deepEqual(r.rows[0]!.timeline, r.rows[1]!.timeline);
  assert.deepEqual(r.rows[0]!.decisions, r.rows[1]!.decisions);
  assert.deepEqual(r.rows[0]!.policyTrace, r.rows[1]!.policyTrace);
  assert.deepEqual(r.rows.map(row => row.feasible), [false, true]);
  const raw = r.metrics.find(m => m.method === 'marginOnly')!;
  const fog = r.metrics.find(m => m.method === 'fogMode')!;
  assert.equal(raw.missed, 1);
  assert.equal(raw.unnecessary, 0);
  assert.equal(fog.missed, 0);
  assert.equal(fog.unnecessary, 1);
  assert.equal(fog.meanLeadMinutes, 61);
  assert.equal(raw.meanLeadMinutes, null);
});

test('Phase 4 cached profile misses remain visible without leaking later lifecycle events', () => {
  const r = backtest(cases());
  assert.equal(r.framesPerMethod, 120);
  assert.equal(r.policy.evaluated, true);
  const misses = r.rows.filter(row => row.feasible === false &&
    !row.timeline.some(check => r.warningLevels.includes(check.fogMode)));
  assert.deepEqual(misses.map(row => [row.scenario, row.passenger.profilePreset]),
    [['profiles', 'family'], ['profiles', 'senior']]);
  for (const row of misses) {
    assert.equal(Date.parse(row.outcome!.departure) - Date.parse(row.outcome!.arrival), 29 * 60_000);
    assert.deepEqual(row.timeline.map(check => check.fogMode), ['WATCH', 'WATCH', 'WATCH']);
  }
  const item = get('infeasible');
  const prefix = item.scenario.observations.filter(o => Date.parse(o.fetchedAt) <= Date.parse(item.cutoff));
  assert.equal(prefix.length, 16);
  assert.deepEqual(backtest([item]), backtest([{ ...item, scenario: { ...item.scenario, observations: prefix } }]));
});

test('future recovery is invisible before receipt; clearing does not erase earlier warnings', () => {
  const item = get('recovery');
  const early = backtest([{ ...item, cutoff: get('first-delayed').cutoff }], luggage);
  const full = backtest([item], luggage);
  assert.deepEqual(early.rows[0]!.timeline, full.rows[0]!.timeline.slice(0, 2));
  assert.ok(early.metrics.every(m => m.stillWarningFeasible === 1));
  assert.ok(full.metrics.every(m => m.unnecessary === 1));
  assert.deepEqual(full.metrics.map(m => m.stillWarningFeasible), [1, 0, 0]);
  assert.deepEqual(full.metrics.map(m => m.transitions), [1, 2, 2]);
});

test('missing truth retains stale checks but contributes no outcome metrics', () => {
  const r = backtest([get('stale')], luggage);
  assert.equal(r.feasible + r.infeasible, 0);
  assert.equal(r.framesPerMethod, 3);
  assert.equal(r.adjacentPairs, 2);
  assert.deepEqual(r.metrics.map(m => m.unknown), [0, 0, 1]);
  assert.ok(r.metrics.every(m => m.leadSamples + m.unnecessary + m.missed === 0));
});

test('feasibility includes exact equality; reject inconsistent outcomes and post-departure cutoffs', () => {
  const item = get('profiles');
  const r = backtest([item], [29, 30].map(requiredTransferMinutes =>
    ({ profilePreset: 'custom', requiredTransferMinutes })));
  assert.deepEqual(r.rows.map(row => row.feasible), [true, false]);
  assert.throws(() => backtest([{ ...item, cutoff: item.outcome!.departure }]), /cutoff/);
  assert.throws(() => backtest([{ ...item, outcome: get('recovery').outcome }]), /contradicts/);
});
