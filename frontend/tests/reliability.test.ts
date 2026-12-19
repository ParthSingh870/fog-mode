import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { simulatedScenarios } from '../dev/replayScenarios';
import { lifecycle } from '../dev/backtest/lifecycle';
import { playback, start, visibleFrames, type Playback } from '../src/replay/playback';
import { decisions, Reliability } from '../src/replay/Reliability';

const scenario = (id: string) => simulatedScenarios().find(s => s.id === id)!;
const luggage = { profilePreset: 'luggage' } as const;
const seek = (s: Playback, index: number) => playback(s, { type: 'seek', index });
const rows = (s: Playback) => decisions(s, visibleFrames(s, luggage));
const full = () => start(scenario('infeasible'));
const render = (state: Playback) => renderToStaticMarkup(createElement(Reliability, {
  state, frames: visibleFrames(state, luggage), dispatch() {},
}));

test('duplicate receipt preserves both source timestamps and pending confirmation', () => {
  const first = seek(full(), 1);
  const copied = playback(first, { type: 'duplicate' });
  const frames = visibleFrames(copied, luggage);
  for (const train of ['trainA', 'trainB'] as const) {
    assert.equal(frames[2]![train]!.sourceUpdatedAt, frames[1]![train]!.sourceUpdatedAt);
    assert.notEqual(frames[2]![train]!.fetchedAt, frames[1]![train]!.fetchedAt);
  }
  const trace = rows(seek(copied, 4));
  assert.equal(trace[1]!.reason, 'AWAITING_SECOND_FRESH_CONFIRMATION');
  for (const read of trace.slice(2, 4)) {
    assert.equal(read.fresh, false);
    assert.equal(read.reason, 'CACHED_READ_NO_CONFIRMATION');
    assert.equal(read.event, undefined);
  }
  assert.equal(trace[4]!.event?.level, 'WATCH');
  assert.deepEqual(seek(copied, 1), first);
});

test('frozen clock excludes intervening forecasts, becomes UNKNOWN and resets cleanly', () => {
  const original = start(scenario('recovery'));
  const frozen = playback(original, { type: 'freeze' });
  const frames = visibleFrames(frozen, luggage);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[1]!.trainB, frames[0]!.trainB);
  assert.equal(frames[1]!.fogMode.stale, true);
  const last = rows(frozen).at(-1)!;
  assert.equal(last.risk, 'UNKNOWN');
  assert.equal(last.fresh, false);
  assert.equal(last.event?.kind, 'UNKNOWN_NOTICE');
  assert.doesNotMatch(render(frozen), /18:20|17:12/);
  assert.deepEqual(playback(frozen, { type: 'restart' }), original);
  assert.deepEqual(seek(frozen, 0), original);
});

test('ACK follows the alert; higher severity and recovery survive while reminders are suppressed', () => {
  const watch = playback(seek(full(), 3), { type: 'ack' });
  const critical = seek(watch, 6);
  assert.equal(rows(critical).at(-1)?.event?.level, 'CRITICAL');
  assert.equal(rows(seek(critical, 7)).at(-1)?.event?.kind, 'REMINDER');
  const ack = playback(critical, { type: 'ack' });
  const trace = rows(seek(ack, 11));
  assert.equal(trace[6]!.event?.level, 'CRITICAL');
  assert.equal(trace[7]!.reason, 'CRITICAL_REMINDER_SUPPRESSED_BY_ACK');
  assert.equal(trace[7]!.risk, 'CRITICAL');
  assert.equal(trace[9]!.event?.kind, 'RECOVERY');
  assert.deepEqual(trace.flatMap(r => r.event ?? []), lifecycle().acknowledged.events);
  assert.match(render(ack), /SIMULATED · Notification preview · Not sent/);
  assert.match(render(ack), /FOG MODE ALERT/);
});

test('WATCH-level RECOVERY in Replay preview communicates improvement without implying SAFE', () => {
  const base = scenario('infeasible');
  const at = (hm: string) => '2026-12-17T' + hm + ':00+05:30';
  const observations = ['17:21', '17:21', '17:44', '17:44'].flatMap((dep, i) => {
    const hm = '16:5' + (i + 1);
    const pair = structuredClone(base.observations.slice(0, 2));
    for (const train of pair) {
      train.fetchedAt = train.sourceUpdatedAt = at(hm);
      const call = train.calls[0]!;
      if (call.departure) call.departure.at = at(dep);
    }
    return pair;
  });
  const watchRecovery = { ...base, observations, decisionCutoff: at('16:55') };
  const fullState = start(watchRecovery);
  const frameList = visibleFrames(seek(fullState, fullState.steps.length - 1), luggage);
  const trace = decisions(seek(fullState, fullState.steps.length - 1), frameList);
  const improvementIndex = trace.findIndex(r => r.event?.kind === 'RECOVERY' && r.event.level === 'WATCH');
  assert.ok(improvementIndex >= 0, 'expected WATCH-level RECOVERY event');
  const improvement = trace[improvementIndex]!;
  assert.equal(improvement.reason, 'CONFIRMED_IMPROVEMENT_TO_WATCH');
  assert.match(improvement.preview ?? '', /FOG MODE CONNECTION IMPROVED/);
  assert.match(improvement.preview ?? '', /still tight/i);
  assert.doesNotMatch(improvement.preview ?? '', /recovered to SAFE/i);
  const html = render(seek(fullState, improvementIndex));
  assert.match(html, /Notify · RECOVERY · WATCH · still tight/);
  assert.match(html, /Fresh updates confirm improvement to WATCH\. Still tight\./);
});

test('rewind removes future ACKs and decisions; changing profile or scenario cannot inherit ACK', () => {
  const ack = playback(seek(full(), 6), { type: 'ack' });
  const earlier = seek(seek(ack, 11), 5);
  assert.deepEqual(rows(earlier), rows(seek(full(), 5)));
  assert.doesNotMatch(render(earlier), /Got it recorded|17:09|17:13|Reminder suppressed/);
  assert.equal(rows(seek(earlier, 7)).at(-1)?.event?.kind, 'REMINDER');
  const changed = playback(ack, { type: 'profile' });
  const custom = { profilePreset: 'custom', requiredTransferMinutes: 52 } as const;
  assert.deepEqual(decisions(changed, visibleFrames(changed, custom)),
    decisions(seek(full(), 6), visibleFrames(seek(full(), 6), custom)));
  assert.notDeepEqual(decisions(changed, visibleFrames(changed, custom)), rows(changed));
  const other = scenario('profiles');
  assert.deepEqual(playback(ack, { type: 'switch', scenario: other }), start(other));
  assert.deepEqual(playback(ack, { type: 'restart' }), full());
});
