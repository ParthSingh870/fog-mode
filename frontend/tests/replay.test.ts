import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { simulatedScenarios } from '../dev/replayScenarios';
import { replay, type Scenario } from '../src/replay/engine';
import { PROFILE_MINUTES } from '../../shared/types';

const clock = (time: string) => ({ now: () => '2026-12-17T' + time + ':00+05:30' });
const example = (id: string) => simulatedScenarios().find(s => s.id === id)!;
const run = (scenario: Scenario, time: string) =>
  replay(scenario, { profilePreset: 'luggage' }, clock(time));

test('sort by instant, batch simultaneous observations and keep frames isolated', () => {
  const scenario = example('both-delayed');
  const expected = run(scenario, '16:35');
  assert.equal(expected.length, 2);
  assert.ok(expected[1]!.fogMode.reasons.includes('BOTH_TRAINS_DELAYED'));
  const reversed = { ...scenario, observations: [...scenario.observations].reverse() };
  assert.deepEqual(run(reversed, '16:35'), expected);
  assert.deepEqual(run(scenario, '16:35'), expected);
  expected[0]!.trainA!.calls.length = 0;
  assert.equal(run(scenario, '16:35')[0]!.trainA!.calls.length, 1);
});

test('seeking backwards gives the same prefix without any future observations', () => {
  const s = example('recovery');
  const complete = run(s, '16:40');
  const prefix = run(s, '16:35');
  assert.deepEqual(prefix, complete.slice(0, 2));
  assert.deepEqual(prefix, run({ ...s, observations: s.observations.slice(0, 3) }, '16:35'));
  const early = run(s, '16:29')[0]!;
  assert.equal(early.trainA, null);
  assert.equal(early.trainB, null);
  assert.equal(early.baseline, null);
  assert.equal(early.fogMode.level, 'UNKNOWN');
});

test('receipt, not source time, gates availability; an older delivery cannot rewind a train', () => {
  const s = example('first-delayed');
  const [a, b, late] = s.observations;
  const observations = [a!, { ...b!, fetchedAt: clock('16:33').now() }, late!,
    { ...a!, fetchedAt: clock('16:36').now() }];
  const frames = run({ ...s, observations }, '16:36');
  assert.equal(frames[0]!.trainB, null);
  assert.equal(frames[0]!.baseline, null);
  assert.equal(frames[1]!.fogMode.ageMinutesB, 3);
  assert.deepEqual(frames.at(-1)!.trainA, late);
  assert.equal(frames.at(-1)!.fogMode.ageMinutesB, 6);
  assert.equal(frames.at(-1)!.fogMode.ageMinutesA, 1);
  assert.equal(frames.at(-1)!.fogMode.level, 'CRITICAL');
});

test('reject impossible observations, future source updates and non-simulated inputs', () => {
  const s = example('first-delayed');
  const a = s.observations[0]!;
  assert.equal(run(s, '16:30')[0]!.fogMode.etaA?.provenance, 'predicted');
  assert.throws(() => run({ ...s, observations: [{ ...a, label: 'RECORDED' }] }, '16:30'), /SIMULATED/);
  assert.throws(() => run({ ...s, observations: [{ ...a, sourceUpdatedAt: clock('16:31').now() }] },
    '16:30'), /Future source/);
  a.calls[0]!.arrival!.provenance = 'observed';
  assert.throws(() => run(s, '16:30'), /Future observed/);
});

test('B delay improves Fog Mode while the A-only baseline still uses the original schedule', () => {
  const frames = run(example('recovery'), '16:40');
  const before = frames[1]!;
  const after = frames[2]!;
  assert.equal(before.fogMode.level, 'CRITICAL');
  assert.equal(after.fogMode.level, 'SAFE');
  assert.deepEqual(before.trainA, after.trainA);
  assert.deepEqual(before.baseline, after.baseline);
  assert.deepEqual(after.baseline, { availableMinutes: 18, marginMinutes: -7, level: 'CRITICAL' });
  assert.equal(after.fogMode.marginMinutes, 43);
});

test('all presets and custom transfer times use identical railway inputs', () => {
  const s = example('profiles');
  for (const profilePreset of Object.keys(PROFILE_MINUTES) as (keyof typeof PROFILE_MINUTES)[]) {
    const minutes = PROFILE_MINUTES[profilePreset];
    const preset = replay(s, { profilePreset }, clock('17:05'));
    assert.deepEqual(preset, replay(s, { profilePreset: 'custom', requiredTransferMinutes: minutes }, clock('17:05')));
    // 17:44 minus 16:50 = 54 min. The clock advances but the cached source does not.
    assert.deepEqual(preset.map(f => f.fogMode.marginMinutes), [54 - minutes, 54 - minutes, 54 - minutes]);
    assert.deepEqual(preset.map(f => f.fogMode.ageMinutesB), [0, 2, 12]);
    assert.deepEqual(preset.map(f => f.fogMode.timeUntilDepartureMinutes), [51, 49, 39]);
    assert.equal(preset.at(-1)!.fogMode.pessimisticMarginMinutes, 54 - minutes - 3);
  }
  assert.equal(run(s, '17:05').at(-1)!.fogMode.level, 'WATCH');
  assert.equal(replay(s, { profilePreset: 'senior' }, clock('17:05')).at(-1)!.fogMode.level, 'WATCH');
  assert.equal(replay(s, { profilePreset: 'extra_mobility' }, clock('17:05')).at(-1)!.fogMode.level, 'AT_RISK');
  const fresh = example('infeasible');
  assert.equal(run(fresh, '16:59').at(-1)!.fogMode.level, 'AT_RISK');
  assert.equal(replay(fresh, { profilePreset: 'senior' }, clock('16:59')).at(-1)!.fogMode.level, 'CRITICAL');
  for (const requiredTransferMinutes of [0, 241, 1.5, NaN]) {
    assert.throws(() => replay(s, { profilePreset: 'custom', requiredTransferMinutes }, clock('17:05')), RangeError);
  }
});

test('ticks age unchanged data and move to UNKNOWN without a new observation', () => {
  const frames = run(example('stale'), '16:47');
  assert.deepEqual(frames.map(f => f.fogMode.ageMinutesA), [0, 15, 16, 17]);
  assert.equal(frames[1]!.fogMode.stale, false);
  assert.equal(frames[2]!.fogMode.level, 'UNKNOWN');
  assert.equal(frames[2]!.fogMode.stale, true);
  assert.match(frames[2]!.explanation.en, /stale/i);
  assert.deepEqual(frames[0]!.trainB, frames[3]!.trainB);
});

test('existing demo progression preserves provenance, explanations and simulation labels', () => {
  const frames = run(example('infeasible'), '17:10');
  const times = ['16:50', '16:53', '16:55', '16:57', '16:59', '17:01', '17:03', '17:09', '17:10'];
  assert.deepEqual(frames.map(f => Date.parse(f.at)), times.map(t => Date.parse(clock(t).now())));
  assert.deepEqual(frames.map(f => f.fogMode.level),
    ['SAFE', 'WATCH', 'WATCH', 'WATCH', 'AT_RISK', 'AT_RISK', 'CRITICAL', 'CRITICAL', 'CRITICAL']);
  assert.deepEqual(frames.map(f => f.fogMode.ageMinutesA), [0, 0, 2, 0, 0, 0, 0, 0, 1]);
  assert.equal(frames.at(-1)!.fogMode.timeUntilDepartureMinutes, 4);
  const full = run(example('infeasible'), '17:17');
  // 17:10 is an injected cutoff tick, not a ninth source receipt.
  assert.deepEqual(full.slice(0, 8), frames.slice(0, 8));
  assert.deepEqual(full.slice(8).map(f => f.fogMode.level), ['SAFE', 'SAFE', 'WATCH', 'WATCH']);
  for (const frame of frames) {
    assert.equal(frame.label, 'SIMULATED');
    assert.equal(frame.fogMode.evaluatedAt, frame.at);
    assert.equal(frame.fogMode.etaA?.provenance, 'observed');
    assert.equal(frame.fogMode.etdB?.provenance, 'predicted');
    assert.match(frame.explanation.en, /SIMULATED/);
    assert.ok(frame.explanation.hinglish);
  }
});
