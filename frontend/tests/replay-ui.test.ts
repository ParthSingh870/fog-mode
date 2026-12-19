import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { simulatedScenarios } from '../dev/replayScenarios';
import { Comparison, Replay } from '../src/replay/Replay';
import { playback, start, visibleFrames, type Playback } from '../src/replay/playback';
import type { AssessmentFrame, Passenger } from '../src/replay/engine';

const scenarios = simulatedScenarios();
const scenario = (id: string) => scenarios.find(s => s.id === id)!;
const initial = () => start(scenario('recovery'));
const luggage: Passenger = { profilePreset: 'luggage' };
function render(state: Playback, passenger = luggage) {
  const frames = visibleFrames(state, passenger);
  return renderToStaticMarkup(createElement(Comparison, {
    frames, station: state.scenario.interchangeStation, seek: () => {},
  }));
}

test('initial screen selects Featured Patna, with seven scenarios, core message and no spoilers', () => {
  const html = renderToStaticMarkup(createElement(Replay, { scenarios }));
  assert.match(html, /value="patna" selected/);
  for (const s of scenarios) assert.ok(html.includes('value="' + s.id + '"'));
  assert.match(html, /Same trains\. Different passengers\. Different connection decisions\./);
  assert.match(html, /SIMULATED/);
  assert.match(html, /08:50/);
  assert.doesNotMatch(html, /10:06|09:33|CRITICAL|Retrospective outcome/);
});

test('pause, restart and switch stop playback; late advances are ignored', () => {
  const running = playback(initial(), { type: 'toggle' });
  const next = playback(running, { type: 'advance' });
  assert.equal(next.index, 1);
  const paused = playback(next, { type: 'toggle' });
  assert.equal(paused.playing, false);
  assert.deepEqual(playback(paused, { type: 'advance' }), paused);
  assert.deepEqual(playback(next, { type: 'restart' }), initial());
  const switched = playback(next, { type: 'switch', scenario: scenario('stale') });
  assert.deepEqual(switched, start(scenario('stale')));
  assert.doesNotMatch(render(switched), /17:12|18:20/);
  const end = playback(next, { type: 'advance' });
  assert.equal(end.playing, false);
  assert.deepEqual(playback(end, { type: 'toggle' }), running);
});

test('compare engine results, then rewind without showing later times, advice or risk rows', () => {
  const last = playback(initial(), { type: 'seek', index: 2 });
  const final = visibleFrames(last, luggage).at(-1)!;
  assert.equal(final.baseline?.level, 'CRITICAL');
  assert.equal(final.fogMode.level, 'SAFE');
  const html = render(last);
  assert.match(html, /CRITICAL[\s\S]*?SAFE/);
  assert.match(html, /still uses 17:30/);
  assert.match(html, /predicted departure at 18:20/);
  assert.match(html, /\+43 min/);
  assert.match(html, /-7 min/);
  const back = playback(last, { type: 'seek', index: 1 });
  const earlier = render(back);
  assert.doesNotMatch(earlier, /18:20|16:40|SAFE|comfortable|\+43 min/);
  assert.equal(earlier.match(/<button/g)?.length, 2);
  assert.deepEqual(visibleFrames(back, luggage), visibleFrames(last, luggage).slice(0, 2));
  assert.equal(render(playback(back, { type: 'seek', index: 0 })), render(initial()));
});

test('profile changes recalculate the full visible comparison at the same clock', () => {
  const state = playback(start(scenario('profiles')), { type: 'seek', index: 1 });
  const custom: Passenger = { profilePreset: 'custom', requiredTransferMinutes: 40 };
  const changed = visibleFrames(state, custom);
  assert.deepEqual(changed.map(f => f.at), visibleFrames(state, luggage).map(f => f.at));
  assert.ok(changed.every(f => f.requiredTransferMinutes === 40));
  // Cached at 16:55: the same 54-minute gap gives buffered margins of 26 and 11.
  assert.equal(visibleFrames(state, luggage).at(-1)!.fogMode.pessimisticMarginMinutes, 26);
  assert.equal(changed.at(-1)!.fogMode.pessimisticMarginMinutes, 11);
  assert.match(render(state), /WATCH/);
  assert.match(render(state, custom), /49 min until expected departure/);
  assert.match(render(state, custom), /\+14 min/);
  assert.doesNotMatch(render(state, custom), /25 min/);
  const longer: Passenger = { profilePreset: 'custom', requiredTransferMinutes: 52 };
  assert.equal(visibleFrames(state, longer).at(-1)!.fogMode.level, 'CRITICAL');
  assert.match(render(state, longer), /CRITICAL/);

  const full = start(scenario('infeasible'));
  const fresh = playback(full, { type: 'seek', index: full.steps.indexOf('2026-12-17T11:29:00.000Z') });
  assert.match(render(fresh), /AT RISK/);
  assert.match(render(fresh, custom), /CRITICAL/);
  assert.match(render(fresh, custom), /22 min until expected departure/);
});

test('clock-only steps expose staleness and qualify the naive comparison', () => {
  const state = playback(start(scenario('stale')), { type: 'seek', index: 2 });
  const html = render(state);
  assert.match(html, /UNKNOWN/);
  assert.match(html, /16 min old/);
  assert.match(html, /Ignores stale updates/);
  assert.match(html, /Unavailable/);
});

test('all seven replays keep the Action Window on the visible clock, including stale and rewind', () => {
  assert.equal(scenarios.length, 7);
  for (const scenario of scenarios) {
    const first = start(scenario);
    const lastDecision = first.steps.length - (scenario.ending ? 2 : 1);
    for (let index = 0; index <= lastDecision; index++) {
      const state = playback(first, { type: 'seek', index });
      const frame: AssessmentFrame = visibleFrames(state, luggage).at(-1)!;
      assert.equal(frame.at, state.steps[index]);
      assert.equal(frame.fogMode.dataLabel, 'SIMULATED');
      const html = render(state);
      assert.match(html, /aria-label="Action window"/);
      assert.doesNotMatch(html, /Retrospective outcome/);
      if (frame.fogMode.stale) assert.doesNotMatch(html, /Estimated latest arrival|until expected departure/);
    }
    const frozen = playback(first, { type: 'freeze' });
    if (frozen.frozenAt) {
      assert.doesNotMatch(render(frozen), /Estimated latest arrival/);
      assert.equal(render(playback(frozen, { type: 'seek', index: 0 })), render(first));
    }
  }
});
