import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cases } from '../dev/backtest/cases';
import { backtest, classifyFixedBuffer10, FIXED_BUFFER_MINUTES } from '../dev/backtest/evaluate';
import { markdown } from '../dev/backtest/report';
import { applyScheduleConstraint, auditScheduleAdherence } from '../dev/backtest/scheduleConstrained';
import { stressCases } from '../dev/backtest/urgencyCases';
import { replay, type Passenger } from '../src/replay/engine';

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
  assert.equal(result.policy.metrics.length, 5);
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
  assert.deepEqual(full.metrics.map(m => m.stillWarningFeasible), [1, 0, 0, 0]);
  assert.deepEqual(full.metrics.map(m => m.transitions), [1, 2, 1, 2]);
});

test('missing truth retains stale checks but contributes no outcome metrics', () => {
  const r = backtest([get('stale')], luggage);
  assert.equal(r.feasible + r.infeasible, 0);
  assert.equal(r.framesPerMethod, 3);
  assert.equal(r.adjacentPairs, 2);
  assert.deepEqual(r.metrics.map(m => m.unknown), [0, 0, 1, 1]);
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

test('fixed 10-minute buffer arithmetic, boundary thresholds and matched validity gates', () => {
  assert.equal(FIXED_BUFFER_MINUTES, 10);
  const item = get('twin-on-time');
  // 16:54 -> 17:30 = 36 min gap; after fixed 10-min buffer = 26 - required.
  const baseFrame = replay(item.scenario, { profilePreset: 'luggage' }, { now: () => item.cutoff })[0]!;
  const boundary = (requiredTransferMinutes: number) =>
    classifyFixedBuffer10({ ...baseFrame, requiredTransferMinutes });
  // Wait: raw gap is 36 min. Minus 10 min fixed buffer = 26 min available before required.
  // Check exact boundaries: 30 -> SAFE, 10 -> WATCH, 0 -> AT_RISK, -1 -> CRITICAL.
  assert.equal(boundary(26), 'AT_RISK');   // 36 - 26 - 10 = 0
  assert.equal(boundary(27), 'CRITICAL');  // 36 - 27 - 10 = -1
  assert.equal(boundary(16), 'WATCH');     // 36 - 16 - 10 = 10
  assert.equal(boundary(17), 'AT_RISK');   // 36 - 17 - 10 = 9
  // Same gap widened via etdB to verify SAFE boundary at 30.
  const safeFrame = {
    ...baseFrame,
    requiredTransferMinutes: 25,
    fogMode: {
      ...baseFrame.fogMode,
      etdB: { at: '2026-12-17T17:59:00+05:30', provenance: 'predicted' as const },
    },
  };
  assert.equal(classifyFixedBuffer10(safeFrame), 'SAFE'); // 65 - 25 - 10 = 30
  // Stale/UNKNOWN and MISSED mirror Fog Mode gates.
  assert.equal(classifyFixedBuffer10({ ...baseFrame, fogMode: { ...baseFrame.fogMode, level: 'UNKNOWN', stale: true } }), 'UNKNOWN');
  assert.equal(classifyFixedBuffer10({ ...baseFrame, fogMode: { ...baseFrame.fogMode, level: 'MISSED' } }), 'MISSED');
  // Overdue unconfirmed post-arrival departure mirrors B7.6B: UNKNOWN for SAFE/WATCH, CRITICAL if independently tight.
  assert.equal(classifyFixedBuffer10({
    ...baseFrame,
    requiredTransferMinutes: 1,
    fogMode: {
      ...baseFrame.fogMode,
      transferState: 'ARRIVED_PROGRESS_UNKNOWN',
      etdB: { ...baseFrame.fogMode.etdB!, provenance: 'predicted' },
      timeUntilDepartureMinutes: -1,
    },
  }), 'UNKNOWN');
  assert.equal(classifyFixedBuffer10({
    ...baseFrame,
    requiredTransferMinutes: 30,
    fogMode: {
      ...baseFrame.fogMode,
      transferState: 'ARRIVED_PROGRESS_UNKNOWN',
      etdB: { ...baseFrame.fogMode.etdB!, provenance: 'predicted' },
      timeUntilDepartureMinutes: -1,
    },
  }), 'CRITICAL');
});

test('GR 4.02 schedule-constrained sensitivity preserves originals and separates early categories', () => {
  const original = cases();
  const snapshot = JSON.stringify(original);
  const audit = auditScheduleAdherence(original);
  assert.deepEqual(audit.actualEarlyDepartures.map(f => f.scenarioId), ['profiles', 'infeasible']);
  assert.ok(audit.predictedEarlyDepartures.length > 0);
  assert.equal(audit.observedEarlyDepartures.length, 0);
  assert.equal(audit.earlyArrivals.length, 0);

  const constrained = applyScheduleConstraint(original);
  assert.equal(JSON.stringify(original), snapshot, 'original benchmark must remain unmodified');
  assert.deepEqual(constrained.transformations.map(t => [t.scenarioId, t.deltaMinutes]),
    [['profiles', 11], ['infeasible', 17]]);
  const reAudit = auditScheduleAdherence(constrained.experiments);
  assert.equal(reAudit.actualEarlyDepartures.length, 0);
  // Early predictions are retained as robustness inputs.
  assert.equal(reAudit.predictedEarlyDepartures.length, audit.predictedEarlyDepartures.length);
  // Denominators remain consistent across original and constrained benchmark runs.
  const origRes = backtest(original);
  const sensRes = backtest(constrained.experiments);
  assert.equal(sensRes.combinations, origRes.combinations);
  assert.equal(sensRes.feasible + sensRes.infeasible + sensRes.excluded, sensRes.combinations);
  assert.equal(sensRes.framesPerMethod, origRes.framesPerMethod);
  // Identical observation timelines & decisions because only held-out departures were clamped.
  for (let i = 0; i < origRes.rows.length; i++) {
    assert.deepEqual(sensRes.rows[i]!.timeline, origRes.rows[i]!.timeline);
    assert.deepEqual(sensRes.rows[i]!.decisions, origRes.rows[i]!.decisions);
  }
  // Early incoming arrival is never confused with an early departure.
  const baseTwin = get('twin-on-time');
  const earlyArrAudit = auditScheduleAdherence([{
    ...baseTwin,
    outcome: { ...baseTwin.outcome!, arrival: '2026-12-17T16:40:00+05:30', departure: '2026-12-17T17:30:00+05:30' },
  }]);
  assert.equal(earlyArrAudit.actualEarlyDepartures.length, 0);
  assert.equal(earlyArrAudit.earlyArrivals.length, 1);

  // Stress suite stays separate and transforms uniformly too.
  const stress = stressCases();
  const stressConstrained = applyScheduleConstraint(stress);
  assert.equal(auditScheduleAdherence(stressConstrained.experiments).actualEarlyDepartures.length, 0);
});
