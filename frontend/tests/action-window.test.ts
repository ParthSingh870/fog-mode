import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { evaluate } from '../../shared/engine';
import type { RiskEvaluation } from '../../shared/types';
import { simulatedScenarios } from '../dev/replayScenarios';
import { ActionWindow, actionWindow } from '../src/ActionWindow';
import { playback, start, visibleFrames, type Playback } from '../src/replay/playback';
import { decisions } from '../src/replay/Reliability';

const at = (hm: string) => '2026-12-17T' + hm + ':00+05:30';
const render = (evaluation: RiskEvaluation, required = 25) =>
  renderToStaticMarkup(createElement(ActionWindow, { evaluation, required }));
const scenario = (id: string) => start(simulatedScenarios().find(s => s.id === id)!);
const seek = (state: Playback, index: number) => playback(state, { type: 'seek', index });
const frames = (state: Playback, requiredTransferMinutes = 25) =>
  visibleFrames(state, { profilePreset: 'custom', requiredTransferMinutes });
const current = (state: Playback, required = 25) => frames(state, required).at(-1)!.fogMode;

test('replay estimates use the evaluation clock and exactly one fractional buffer', () => {
  const s = seek(scenario('recovery'), 1);
  const ev = current(s);
  const w = actionWindow(ev, 25);
  assert.equal(w.phase, 'before');
  // 17:30 minus 25 minutes and 7.85 minutes (two predictions + 37-minute horizon).
  assert.equal(w.latest, Date.parse('2026-12-17T16:57:09+05:30'));
  assert.equal(w.raw, -7);
  assert.equal(w.buffered, ev.pessimisticMarginMinutes);
  assert.equal(w.remaining, 55);
  assert.match(render(ev), /16:57:09 IST/);
  const later = actionWindow(current(seek(s, 2)), 25);
  assert.equal(later.phase, 'before');
  assert.ok(later.buffered > 0);
  assert.equal(later.latest, Date.parse('2026-12-17T17:47:24+05:30'));
  const senior = actionWindow(current(s, 35), 35);
  assert.equal(senior.phase, 'before');
  assert.equal(senior.latest, w.latest! - 600_000);
});

function assessment(arrival: string, departure: string, observedA = false, observedB = false) {
  const now = at('16:00');
  const common = { startDate: '2026-12-17', sourceUpdatedAt: now, fetchedAt: now,
    label: 'SIMULATED', source: 'simulated' } as const;
  return evaluate({ now, requiredTransferMinutes: 25, interchangeStation: 'PNBE',
    trainA: { ...common, trainNumber: '99201', calls: [{ stationCode: 'PNBE',
      arrival: { at: at(arrival), provenance: observedA ? 'observed' : 'predicted' } }] },
    trainB: { ...common, trainNumber: '99202', calls: [{ stationCode: 'PNBE',
      departure: { at: at(departure), provenance: observedB ? 'observed' : 'predicted' } }] },
  });
}

test('exact buffered fit has no spare time; exact raw fit still has uncertainty', () => {
  const exact = assessment('16:20', '16:52');
  const w = actionWindow(exact, 25);
  assert.equal(w.phase, 'before');
  assert.equal(w.latest, w.arrival);
  assert.equal(w.buffered, 0);
  assert.match(render(exact), /no spare time/);
  const raw = actionWindow(assessment('16:20', '16:45'), 25);
  assert.equal(raw.phase, 'before');
  assert.equal(raw.raw, 0);
  assert.equal(raw.buffered, -7);
});

test('after arrival uses remaining time, never infers walking progress or another deadline', () => {
  const ev = assessment('15:51', '16:22', true);
  const w = actionWindow(ev, 25);
  assert.equal(w.phase, 'arrived');
  assert.equal(w.gap, 31);
  assert.equal(w.remaining, 22);
  assert.equal(w.latest, undefined);
  assert.match(render(ev), /transfer progress is unknown/);
  assert.doesNotMatch(render(ev), /latest arrival/i);
  assert.equal(actionWindow(assessment('15:51', '15:59', true), 25).phase, 'elapsed');
});

test('missing, stale, inconsistent and historical data never produce a planning time', () => {
  const state = scenario('recovery');
  const ev = current(state);
  const stale = current(playback(state, { type: 'freeze' }));
  for (const bad of [stale, { ...ev, etdB: undefined }, { ...ev, totalBufferMinutes: undefined },
    { ...ev, marginMinutes: 999 }, { ...ev, stale: true }, { ...ev, level: 'UNKNOWN' as const }]) {
    assert.equal(actionWindow(bad, 25).phase, 'unknown');
    assert.doesNotMatch(render(bad), /latest arrival/i);
    assert.match(render(bad), /official station board/);
  }
  assert.doesNotMatch(render({ ...ev, dataLabel: 'RECORDED' }), /latest arrival/i);
  assert.match(render({ ...ev, dataLabel: 'LIVE' }), /LIVE/);
});

test('departure distinguishes estimated, confirmed and unknown outcomes', () => {
  const estimated = assessment('16:05', '15:58', false, true);
  const confirmed = assessment('15:59', '15:58', true, true);
  assert.match(render(estimated), /still an estimate/);
  assert.match(render(confirmed), /confirmed by observed/);
  assert.match(render(assessment('15:50', '15:58', true, true)), /Boarding is unknown/);
  for (const ev of [estimated, confirmed]) assert.doesNotMatch(render(ev), /latest arrival/i);
});

test('rewind hides the later departure and planning time; presentation cannot affect policy', () => {
  const end = seek(scenario('recovery'), 2);
  const before = seek(end, 1);
  assert.doesNotMatch(render(current(before)), /18:20|17:47:24/);
  assert.equal(render(current(before)), render(current(seek(scenario('recovery'), 1))));
  const lifecycle = seek(scenario('infeasible'), 11);
  const history = frames(lifecycle);
  const original = structuredClone(decisions(lifecycle, history));
  for (const frame of history) render(frame.fogMode);
  assert.deepEqual(decisions(lifecycle, history), original);
});
