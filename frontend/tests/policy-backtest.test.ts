import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cases } from '../dev/backtest/cases';
import { backtest } from '../dev/backtest/evaluate';
import { lifecycle } from '../dev/backtest/lifecycle';
import { immediate, policyTrace, type Check } from '../dev/backtest/notifications';
import { replay } from '../src/replay/engine';
import type { RiskLevel } from '../../shared/types';

const get = (id: string) => cases().find(c => c.scenario.id === id)!;
const luggage = { profilePreset: 'luggage' } as const;
const at = (hm: string) => '2026-12-17T' + hm + ':00+05:30';

test('immediate controls ignore repeats and outages but escalate and recover', () => {
  const levels: RiskLevel[] = ['WATCH', 'AT_RISK', 'AT_RISK', 'UNKNOWN', 'AT_RISK',
    'CRITICAL', 'AT_RISK', 'WATCH', 'AT_RISK', 'SAFE', 'SAFE'];
  const checks: Check[] = levels.map((level, i) => ({
    at: String(i), naive: level, marginOnly: level, fixedBuffer10: level, fogMode: level,
  }));
  for (const method of ['naive', 'marginOnly', 'fixedBuffer10', 'fogMode'] as const) {
    assert.deepEqual(immediate(checks, method).map(e => e.at), ['1', '5', '8', '9']);
  }
});

test('cached receipt and clock tick cannot confirm; no cross-profile or cross-run carryover', () => {
  const item = get('profiles');
  const first = backtest([item], [{ profilePreset: 'extra_mobility' }]).rows[0]!;
  assert.deepEqual(first.policyTrace.map(t => t.fresh), [true, false, false]);
  assert.equal(first.decisions.fogMode.length, 1);
  assert.equal(first.decisions.policy.length, 0);
  const rerun = backtest([get('infeasible'), item]).rows.at(-1)!;
  assert.deepEqual(first, rerun);
});

test('lifecycle: ACK suppresses a reminder, not recovery or the next episode', () => {
  const { acknowledged: ack, unacknowledged: open, noReceipt } = lifecycle();
  assert.equal(ack.trace.length, 12);
  assert.equal(ack.trace[2]!.reason, 'CACHED_READ_NO_CONFIRMATION');
  assert.deepEqual(ack.events.map(e => e.level), ['WATCH', 'AT_RISK', 'CRITICAL', 'SAFE', 'WATCH']);
  assert.equal(ack.trace[6]!.reason, 'CRITICAL_IMMEDIATE_ESCALATION');
  assert.equal(ack.trace[7]!.reason, 'CRITICAL_REMINDER_SUPPRESSED_BY_ACK');
  assert.equal(ack.events.at(-1)!.episode, 'ep_2');
  assert.equal(open.trace[7]!.reason, 'CRITICAL_REMINDER_1');
  assert.equal(open.trace[8]!.reason, 'AWAITING_RECOVERY_CONFIRMATION');
  assert.equal(open.events.filter(e => e.kind === 'RECOVERY').length, 1);
  assert.ok(noReceipt.events.every(e => !['REMINDER', 'RECOVERY'].includes(e.kind)));
  assert.deepEqual(ack.trace.slice(0, 7), open.trace.slice(0, 7));
});

test('confirmation costs two minutes; lead times are signed and matched', () => {
  const r = backtest([get('infeasible')], [luggage]);
  const policy = r.policy.metrics.find(m => m.strategy === 'policy')!;
  assert.deepEqual(policy.delay, { n: 1, minutes: 2 });
  assert.equal(policy.arrival.minutes, -11);
  assert.equal(policy.departure.minutes, 12);
  assert.equal(policy.matchedDeparture.n, 0);
  assert.equal(policy.repeated, 1);
  const all = backtest(cases());
  assert.ok(all.policy.metrics.every(m => m.matchedArrival.n > 0 &&
    m.matchedDeparture.n === all.policy.infeasible.filter(c => c.matched).length));
  assert.deepEqual(all.policy.infeasible.filter(c => !c.detectedAt).map(c => c.profile), ['family', 'senior']);
});

test('stale data produces one notice; duplicate logical ticks do not advance state', () => {
  const frames = replay(get('stale').scenario, luggage, { now: () => at('16:48') });
  const expected = policyTrace(frames);
  assert.deepEqual(policyTrace(frames.flatMap(frame => [frame, frame])), expected);
  assert.deepEqual(expected.events.map(e => e.kind), ['UNKNOWN_NOTICE']);
  assert.equal(expected.trace.at(-1)!.fresh, false);
});

// Test-only variations use the real evaluator, not preset risk levels.
function freshPair(hm: string, dep: string) {
  const pair = get('infeasible').scenario.observations.slice(0, 2);
  for (const train of pair) {
    train.fetchedAt = train.sourceUpdatedAt = at(hm);
    const call = train.calls[0]!;
    if (call.departure) call.departure.at = at(dep);
  }
  return pair;
}

test('same-episode re-escalation inside cooldown is not a second warning', () => {
  const observations = ['17:21', '17:21', '17:44', '17:44', '17:21', '17:21']
    .flatMap((dep, i) => freshPair('16:5' + (i + 1), dep));
  const frames = replay({ ...get('infeasible').scenario, observations }, luggage, { now: () => at('16:56') });
  const actual = policyTrace(frames);
  assert.equal(actual.trace.at(-1)!.reason, 'AT_RISK_COOLDOWN_ACTIVE');
  // B7.2: emits one actionable AT_RISK warning followed by one confirmed WATCH improvement; cooldown suppresses repeat AT_RISK warning
  assert.deepEqual(actual.events.map(e => [e.kind, e.level]), [['ESCALATION', 'AT_RISK'], ['RECOVERY', 'WATCH']]);
});

test('estimated miss stays active, confirmed chronology closes even after ACK', () => {
  const observations = ['16:53', '16:56'].flatMap((hm, i) => {
    const pair = freshPair(hm, '16:51');
    for (const train of pair) {
      const call = train.calls[0]!;
      if (call.arrival) call.arrival = { at: at('16:55'), provenance: i ? 'observed' : 'predicted' };
      if (call.departure) call.departure.provenance = 'observed';
    }
    return pair;
  });
  const frames = replay({ ...get('infeasible').scenario, observations }, luggage, { now: () => at('16:57') });
  const actual = policyTrace(frames, { ack: {
    journeyId: 'test', ackedEpisodeId: 'ep_1', ackedLevel: 'MISSED', ackedAt: at('16:54'),
    ackVersion: 1, updatedAt: at('16:54'),
  } });
  assert.deepEqual(actual.events.map(e => e.kind), ['MISSED_ESTIMATED', 'MISSED_CONFIRMED']);
  assert.deepEqual(actual.trace.map(t => t.status), ['ACTIVE', 'RESOLVED_MISSED_CONFIRMED']);
});
