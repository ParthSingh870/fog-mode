import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { evaluate } from '../../shared/engine';
import type { RiskEvaluation } from '../../shared/types';
import { simulatedScenarios } from '../dev/replayScenarios';
import { ActionWindow, actionWindow, verdictPresentation } from '../src/ActionWindow';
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

function b7PostArrival(nowHm: string, arrivalHm = '17:00', departureHm = '18:00', required = 25,
  opts: { observedB?: boolean; cancelledB?: boolean; stale?: boolean } = {}) {
  const now = at(nowHm);
  const updated = opts.stale ? at('17:30') : now;
  const common = { startDate: '2026-12-17', sourceUpdatedAt: updated, fetchedAt: now,
    label: 'SIMULATED', source: 'simulated' } as const;
  return evaluate({ now, requiredTransferMinutes: required, interchangeStation: 'PNBE',
    trainA: { ...common, trainNumber: '99201', calls: [{ stationCode: 'PNBE',
      arrival: { at: at(arrivalHm), provenance: 'observed' } }] },
    trainB: { ...common, trainNumber: '99202', calls: [{ stationCode: 'PNBE',
      departure: { at: at(departureHm), provenance: opts.observedB ? 'observed' : 'predicted' },
      cancelled: opts.cancelledB }] },
  });
}

test('B7 post-arrival SAFE with 2 min remaining prioritises remaining time and neutralises original gap margin', () => {
  const ev = b7PostArrival('17:58');
  assert.equal(ev.level, 'SAFE');
  assert.equal(ev.transferState, 'ARRIVED_PROGRESS_UNKNOWN');
  assert.equal(ev.timeUntilDepartureMinutes, 2);
  assert.equal(ev.connectionGapMinutes, 60);
  const p = verdictPresentation(ev, 25);
  assert.equal(p.tone, 'WATCH');
  assert.equal(p.headline, 'Departure approaching');
  assert.equal(p.qualifySafe, true);
  const html = render(ev, 25);
  assert.match(html, /Until expected departure at check/);
  assert.match(html, /2 min/);
  assert.match(html, /Original gap: 60 min/);
  assert.match(html, /Refer to the remaining time above, not the original gap/);
  assert.match(html, /Original gap margin/);
  assert.match(html, /transfer progress is unknown/);
  assert.match(html, /aw-legend-item[^>]*>[\s\S]*?Original gap/);
  assert.doesNotMatch(html, /Remaining margin|Available gap|before you transfer|Use the remaining time below|aw-metric positive|latest arrival|comfortable/i);
});

test('B7 post-arrival SAFE with substantial remaining time keeps neutral tone and original-gap labels', () => {
  const ev = b7PostArrival('17:20');
  assert.equal(ev.level, 'SAFE');
  assert.equal(ev.timeUntilDepartureMinutes, 40);
  const p = verdictPresentation(ev, 25);
  assert.equal(p.tone, 'UNKNOWN');
  assert.equal(p.headline, 'Transfer progress unknown');
  assert.equal(p.qualifySafe, true);
  const html = render(ev, 25);
  assert.match(html, /40 min/);
  assert.match(html, /Original gap margin/);
  assert.doesNotMatch(html, /Remaining margin|Available gap|aw-metric positive|before you transfer|comfortable/i);
});

test('B7 post-arrival caution threshold aligns with backend 30 min window and longer profiles', () => {
  // 28 min remaining with 25 min required matches backend remMins < 30 caution window.
  const ev28 = b7PostArrival('17:32', '17:00', '18:00', 25);
  assert.equal(ev28.level, 'SAFE');
  assert.equal(ev28.timeUntilDepartureMinutes, 28);
  assert.equal(verdictPresentation(ev28, 25).tone, 'WATCH');
  assert.equal(verdictPresentation(ev28, 25).headline, 'Departure approaching');

  // 40 min remaining with 45 min required (extra mobility) on a SAFE original gap (80 min) also triggers caution.
  const evLong = b7PostArrival('17:40', '17:00', '18:20', 45);
  assert.equal(evLong.level, 'SAFE');
  assert.equal(evLong.timeUntilDepartureMinutes, 40);
  assert.equal(verdictPresentation(evLong, 45).tone, 'WATCH');
  assert.equal(verdictPresentation(evLong, 45).headline, 'Departure approaching');

  // Expandable details preserve calculation breakdown accessibly.
  const html = render(ev28, 25);
  assert.match(html, /<details class="aw-details"><summary>Gap breakdown &amp; calculation details<\/summary>/);
});

test('B7 post-arrival elapsed, stale, cancelled, shortfall and observed departure remain unambiguous', () => {
  const overdue = b7PostArrival('18:01');
  assert.equal(overdue.level, 'UNKNOWN');
  assert.ok(overdue.reasons.includes('DEPARTURE_DUE_UNCONFIRMED'));
  assert.equal(overdue.stale, false);
  assert.equal(verdictPresentation(overdue, 25).tone, 'UNKNOWN');
  assert.equal(verdictPresentation(overdue, 25).headline, 'Expected departure passed · unconfirmed');
  assert.equal(actionWindow(overdue, 25).phase, 'unknown');
  assert.match(render(overdue, 25), /Expected departure time has passed without confirmation/);
  assert.doesNotMatch(render(overdue, 25), /Original gap margin|latest arrival|comfortable/i);

  const stale = b7PostArrival('17:58', '17:00', '18:00', 25, { stale: true });
  assert.equal(stale.stale, true);
  assert.equal(verdictPresentation(stale, 25).tone, 'UNKNOWN');
  assert.equal(actionWindow(stale, 25).phase, 'unknown');
  assert.doesNotMatch(render(stale, 25), /Original gap margin|latest arrival/i);

  const cancelled = b7PostArrival('17:58', '17:00', '18:00', 25, { cancelledB: true });
  assert.equal(cancelled.level, 'UNKNOWN');
  assert.ok(cancelled.reasons.includes('TRAIN_B_CANCELLED'));
  assert.equal(actionWindow(cancelled, 25).phase, 'unknown');
  assert.doesNotMatch(render(cancelled, 25), /Original gap margin|latest arrival/i);

  const observedDep = b7PostArrival('18:02', '17:00', '18:00', 25, { observedB: true });
  assert.equal(observedDep.level, 'UNKNOWN');
  assert.equal(observedDep.transferState, 'CONNECTING_DEPARTED');
  assert.match(render(observedDep, 25), /Boarding is unknown/);
  assert.doesNotMatch(render(observedDep, 25), /Original gap margin|latest arrival/i);

  const shortfall = b7PostArrival('17:10', '17:00', '17:20', 25);
  assert.equal(shortfall.transferState, 'ARRIVED_PROGRESS_UNKNOWN');
  const htmlShort = render(shortfall, 25);
  assert.match(htmlShort, /Original shortfall/);
  assert.match(htmlShort, /aw-metric negative/);
});

test('B7.6B ActionWindow uses projectedAt clock without double-subtracting elapsed time', () => {
  // Accepted at 17:00 (observed arrival 17:00, predicted dep 18:00, remaining 60 min).
  // Projected at 17:58 (remaining is ALREADY computed by backend as 2 min).
  const projected: RiskEvaluation = {
    ...b7PostArrival('17:58', '17:00', '18:00', 25),
    evaluatedAt: at('17:00'),
    projectedAt: at('17:58'),
    assessmentAgeMinutesA: 0,
    assessmentAgeMinutesB: 0,
    ageMinutesA: 10,
    ageMinutesB: 10,
    timeUntilDepartureMinutes: 2,
  };
  const w = actionWindow(projected, 25);
  assert.equal(w.phase, 'arrived');
  assert.equal(w.now, Date.parse(at('17:58')));
  assert.equal(w.remaining, 2);
  assert.match(render(projected, 25), /2 min/);
  assert.doesNotMatch(render(projected, 25), /60 min<\/div>/);
});
