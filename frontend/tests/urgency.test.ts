import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POLICY_CONFIG } from '../../shared/engine/policyConfig';
import type { AckRecord } from '../../shared/types';
import { cases } from '../dev/backtest/cases';
import { backtest } from '../dev/backtest/evaluate';
import { policyTrace } from '../dev/backtest/notifications';
import { trial } from '../dev/backtest/urgency';
import { stamp, stressCases, stressScenario } from '../dev/backtest/urgencyCases';
import { study } from '../dev/backtest/urgencyStudy';
import { replay, type Scenario } from '../src/replay/engine';

const combined = { urgency: 'full-transfer', spaceReminders: true } as const;
const frames = (scenario: Scenario, end: number) =>
  replay(scenario, { profilePreset: 'luggage' }, { now: () => stamp(end) });
const scenario = (id: string) => stressCases().find(x => x.scenario.id === id)!.scenario;
const ack = (time: number, ackedLevel: AckRecord['ackedLevel']): AckRecord => ({
  journeyId: 'test', ackedAt: stamp(time), updatedAt: stamp(time), ackVersion: 1,
  ackedEpisodeId: 'ep_1', ackedLevel,
});

test('zero intervention matches production decisions and freshness at every public and stress tick', () => {
  const experiments = [...cases(), ...stressCases()];
  const config = { ...POLICY_CONFIG };
  for (const row of backtest(experiments).rows) {
    const s = experiments.find(e => e.scenario.id === row.scenario)!.scenario;
    const input = replay(s, row.passenger, { now: () => row.cutoff });
    const control = trial(input, {});
    assert.deepEqual(control.events, row.decisions.policy);
    assert.deepEqual(control.trace.map(t => [t.at, t.fresh, t.confirmed, t.reason]),
      row.policyTrace.map(t => [t.at, t.fresh, t.confirmed, t.reason]));
    const candidate = trial(input, combined);
    assert.deepEqual(trial(input.flatMap(f => [f, f]), combined), candidate);
    assert.deepEqual(policyTrace(input).events, row.decisions.policy);
  }
  assert.deepEqual(POLICY_CONFIG, config);
});

test('identical prefixes cannot distinguish a short window from a false alarm; recovery needs two fresh checks', () => {
  const a = trial(frames(scenario('short-silence'), 0), combined);
  const b = trial(frames(scenario('brief-false-alarm'), 5), combined);
  assert.deepEqual(a.events.map(e => e.level), ['AT_RISK']);
  assert.deepEqual(a.events[0], b.events[0]);
  assert.deepEqual(b.events.map(e => e.at), [stamp(0), stamp(3)]);
  assert.equal(b.events[1]!.kind, 'RECOVERY');
  assert.equal(b.trace[1]!.reason, 'AWAITING_RECOVERY_CONFIRMATION');
  assert.deepEqual(trial(frames(scenario('brief-false-alarm'), 5), combined, undefined, false).events, a.events);
});

test('exactly one poll qualifies, but not a longer window, a derived estimate or a cached crossing', () => {
  const one = (departure: number) => frames(stressScenario('boundary', [[0, 0, departure]]), 0);
  // Observed A, predicted B: 25 min transfer + 3 min buffer + 5 min poll.
  assert.equal(trial(one(33), combined).events.length, 1);
  assert.equal(trial(one(33.01), combined).events.length, 0);
  assert.equal(trial(one(33), { urgency: 'before' }).events.length, 0);
  const derived = stressScenario('derived', [[0, 0, 38]]);
  derived.observations[1]!.calls[0]!.departure!.provenance = 'derived';
  assert.equal(frames(derived, 0)[0]!.fogMode.level, 'AT_RISK');
  assert.equal(trial(frames(derived, 0), combined).events.length, 0);
  const cache = trial(frames(scenario('cached-crossing'), 8), combined);
  assert.deepEqual(cache.trace.map(t => t.fresh), [true, false, false, false]);
  assert.deepEqual(cache.events, []);
});

test('outage or missing leg is not a recovery, confirmation or a missed connection', () => {
  for (const id of ['feed-loss', 'missing-leg']) {
    const result = trial(frames(scenario(id), 18), combined);
    assert.equal(result.trace.at(-1)!.risk, 'UNKNOWN');
    assert.deepEqual(result.events.map(e => e.kind), ['UNKNOWN_NOTICE']);
  }
});

test('bunched reminder is deferred, not dropped; ACK or absent receipt suppresses both', () => {
  const input = frames(stressScenario('late', [[0, 0, 18], [9, 0, 18]], [10, 13]), 14);
  assert.deepEqual(trial(input, {}).events.map(e => e.at), [stamp(0), stamp(9), stamp(10)]);
  assert.deepEqual(trial(input, combined).events.map(e => e.at), [stamp(0), stamp(9), stamp(14)]);
  assert.equal(trial(input, combined, ack(1, 'CRITICAL')).events.length, 1);
  assert.equal(trial(input, combined, undefined, false).events.length, 1);
});

test('ACK does not silence higher severity, fresh recovery, a new episode or confirmed miss', () => {
  const escalating = frames(scenario('deterioration'), 6);
  assert.deepEqual(trial(escalating, combined, ack(3, 'AT_RISK')).events.map(e => e.level),
    ['AT_RISK', 'CRITICAL']);
  const relapse = frames(scenario('recovery-relapse'), 6);
  assert.deepEqual(trial(relapse, combined, ack(1, 'CRITICAL')).events.map(e => [e.level, e.episode]),
    [['CRITICAL', 'ep_1'], ['SAFE', 'ep_1'], ['CRITICAL', 'ep_2']]);
  const missed = frames(stressScenario('departed', [[2, 4, 1], [5, 4, 1]]), 6);
  const result = trial(missed, combined, ack(3, 'MISSED'));
  assert.deepEqual(result.events.map(e => e.kind), ['MISSED_ESTIMATED', 'MISSED_CONFIRMED']);
  assert.equal(result.trace.at(-1)!.close, 'RESOLVED_MISSED_CONFIRMED');
  assert.deepEqual(result.events, policyTrace(missed, { ack: ack(3, 'MISSED') }).events);
});

test('same-episode cooldown survives urgent re-entry', () => {
  const input = frames(stressScenario('oscillation', [[0, 0, 32], [1, 0, 45], [2, 0, 45], [3, 0, 32]]), 3);
  const result = trial(input, combined);
  assert.equal(result.trace.at(-1)!.reason, 'AT_RISK_COOLDOWN_ACTIVE');
  // B7.2: one AT_RISK warning + one confirmed WATCH improvement; urgent AT_RISK re-entry inside cooldown remains suppressed
  assert.deepEqual(result.events.map(e => [e.kind, e.level]), [['ESCALATION', 'AT_RISK'], ['RECOVERY', 'WATCH']]);
});

test('benchmark and stress stay separate, matched timing and adverse results remain visible', () => {
  const { original, stress } = study();
  assert.deepEqual([original.runs, original.excluded, original.unknown], [40, 5, 5]);
  assert.deepEqual(original.metrics.slice(0, 2).map(m => [m.missed, m.total, m.repeated, m.needless]),
    [[2, 39, 0, 8], [4, 50, 11, 6]]);
  assert.ok(original.metrics.every(m => m.matchedArrival?.n === 12));
  const candidate = original.metrics.find(m => m.strategy === 'combined')!;
  assert.deepEqual([candidate.missed, candidate.total, candidate.repeated], [3, 47, 8]);
  assert.deepEqual(original.audit.filter(r => r.feasible === false && !r.combined)
    .map(r => [r.scenario, r.profile]), [['profiles', 'family'], ['profiles', 'senior'], ['twin-late', 'luggage']]);
  const actual = stress.metrics.find(m => m.strategy === 'phase4')!;
  const proposed = stress.metrics.find(m => m.strategy === 'combined')!;
  assert.ok(proposed.missed < actual.missed && proposed.needless > actual.needless && proposed.total > actual.total);
  assert.equal(proposed.relapses, 5);
});
