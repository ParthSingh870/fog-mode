import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { patnaFixture, patnaScenario } from '../dev/patna';
import { cases } from '../dev/backtest/cases';
import { stationExperiment, recordedSnapshot } from '../dev/backtest/stations';
import { backtest } from '../dev/backtest/evaluate';
import { markdown } from '../dev/backtest/report';
import { reconstruct } from '../src/replay/stations';
import { playback, start, visibleFrames, visibleOutcome } from '../src/replay/playback';
import { decisions } from '../src/replay/Reliability';
import { Outcome, Comparison } from '../src/replay/Replay';
import { replay } from '../src/replay/engine';

const luggage = { profilePreset: 'luggage' } as const;
const at = (hm: string) => '2026-02-08T' + hm + ':00+05:30';
const through = (hm: string) => ({ now: () => at(hm) });

test('station reconstruction sorts receipts, preserves sources and uses only the visible prefix', () => {
  const f = patnaFixture();
  const scenario = reconstruct(f);
  const prefix = replay(scenario, luggage, through('09:17'));
  const changed = structuredClone(f);
  changed.observations[9]!.calls[0]!.scheduledDeparture = at('09:10');
  changed.outcome!.departure.at = at('11:00');
  const altered = reconstruct({ ...changed, observations: [...changed.observations].reverse() });
  assert.deepEqual(replay(altered, luggage, through('09:17')), prefix);
  const frame = prefix.at(-1)!;
  assert.equal(frame.fogMode.etaA?.provenance, 'derived');
  assert.equal(Date.parse(frame.fogMode.etaA!.at), Date.parse(at('09:30')));
  assert.equal(frame.trainB!.sourceUpdatedAt, at('09:12'));
  assert.equal(frame.fogMode.level, 'CRITICAL');
  const final = replay(scenario, luggage, through('12:00')).at(-1)!;
  assert.equal(Date.parse(final.at), Date.parse(f.cutoff));
  assert.equal(final.fogMode.etaA?.provenance, 'observed');
  assert.equal(final.fogMode.etdB?.provenance, 'derived');
  assert.equal(final.baseline?.level, 'CRITICAL');
  assert.equal(final.fogMode.level, 'WATCH');
});

test('missing updates stay unknown and late receipts cannot appear early', () => {
  const f = patnaFixture();
  f.observations[0]!.fetchedAt = at('08:52');
  const prefix = replay(reconstruct(f), luggage, through('08:52'));
  assert.equal(prefix[0]!.trainA, null);
  assert.equal(prefix[0]!.fogMode.level, 'UNKNOWN');
  assert.equal(prefix[1]!.fogMode.ageMinutesA, 2);
  f.observations[0]!.calls[0]!.departure!.provenance = 'predicted';
  const missing = replay(reconstruct(f), luggage, through('08:52')).at(-1)!;
  assert.equal(missing.fogMode.etaA, undefined);
  assert.equal(missing.fogMode.level, 'UNKNOWN');
  assert.equal(backtest([stationExperiment({ ...f, outcome: null })]).excluded, 5);
});

test('outcome is its own step, has no policy decision, and disappears on rewind', () => {
  const s = start(patnaScenario());
  const final = playback(s, { type: 'seek', index: s.steps.length - 1 });
  const before = playback(final, { type: 'seek', index: s.steps.length - 2 });
  assert.equal(visibleOutcome(before), undefined);
  const frames = visibleFrames(before, luggage);
  assert.deepEqual(visibleFrames(final, luggage), frames);
  assert.doesNotMatch(renderToStaticMarkup(createElement(Comparison, {
    frames, station: 'PNBE', seek() {},
  })), /10:06|Retrospective outcome/);
  const ending = visibleOutcome(final)!;
  assert.equal(ending.gap, 33);
  const html = renderToStaticMarkup(createElement(Outcome, { ending,
    passenger: { profilePreset: 'custom', requiredTransferMinutes: 33 }, custom: '33', back() {} }));
  assert.match(html, /SIMULATED · Retrospective outcome/);
  assert.match(html, /10:06/);
  assert.match(html, /does not establish/);
  assert.equal(html.match(/<td>Yes/g)?.length, 4);
  assert.equal(html.match(/<td>No/g)?.length, 2);
  assert.deepEqual(backtest([stationExperiment(patnaFixture())]).rows.map(r => r.feasible),
    [true, true, true, false, false]);
});

test('duplicate and freeze controls respect as-of receipt and the decision cutoff', () => {
  const initial = start(patnaScenario());
  const duplicate = playback(initial, { type: 'duplicate' });
  assert.equal(decisions(duplicate, visibleFrames(duplicate, luggage)).at(-1)!.fresh, false);
  const frozen = playback(duplicate, { type: 'freeze' });
  assert.equal(visibleFrames(frozen, luggage).at(-1)!.fogMode.level, 'UNKNOWN');
  assert.equal(visibleOutcome(frozen), undefined);
  assert.deepEqual(playback(frozen, { type: 'restart' }), initial);
  const cutoff = playback(initial, { type: 'seek', index: initial.steps.length - 2 });
  assert.equal(playback(cutoff, { type: 'duplicate' }), cutoff);
  assert.equal(playback(cutoff, { type: 'freeze' }), cutoff);
});

test('reject mixed modes, future events, inconsistent outcomes and invalid provenance', () => {
  const f = patnaFixture();
  assert.throws(() => reconstruct({ ...f, label: 'RECORDED' }), /mismatch/);
  assert.throws(() => reconstruct({ ...f, cutoff: 'bad' }), /timestamp/);
  assert.throws(() => reconstruct({ ...f, cutoff: at('10:07') }), /outcome/);
  f.observations[0]!.calls[0]!.departure!.at = at('08:51');
  assert.throws(() => reconstruct(f), /Future observed/);
  f.outcome!.departure.provenance = 'predicted';
  assert.throws(() => reconstruct(f), /outcome/);
});

test('fictional recorded-mode adapter keeps unknown freshness and cannot publish as simulation', () => {
  const f = patnaFixture();
  const a = recordedSnapshot({ success: true, data: { ...f.trainA, route: [] } }, at('08:50'));
  assert.equal(a.sourceUpdatedAt, undefined);
  assert.equal(a.source, 'recorded');
  const item = stationExperiment({ ...f, observations: [a], label: 'RECORDED' });
  assert.equal(replay(item.scenario, luggage, through('08:50'))[0]!.fogMode.dataLabel, 'RECORDED');
  const result = backtest([item]);
  assert.equal(result.label, 'RECORDED');
  assert.throws(() => markdown(result), /simulations only/);
  assert.throws(() => backtest([item, cases()[0]!]), /one data mode/);
});

test('original benchmark remains independent; needless warnings require ten minutes spare', () => {
  const r = backtest(cases());
  assert.deepEqual([r.scenarios, r.evaluated, r.excluded, r.framesPerMethod], [8, 35, 5, 120]);
  assert.deepEqual(r.metrics.map(m => m.missed), [4, 3, 1, 2]);
  assert.deepEqual(r.policy.metrics.map(m => [m.total, m.missed]), [[29,4],[35,3],[42,1],[39,2],[50,4]]);
  const twin = cases().find(c => c.scenario.id === 'twin-on-time')!;
  // Held-out 16:56 to 17:33 gives 37 minutes: exactly 10 spare versus 9.
  const result = backtest([twin], [27, 28].map(requiredTransferMinutes =>
    ({ profilePreset: 'custom', requiredTransferMinutes })));
  const immediate = result.policy.metrics.find(m => m.strategy === 'fogMode')!;
  assert.equal(immediate.feasibleWarned, 2);
  assert.equal(immediate.needlessWarned, 1);
  assert.equal(immediate.decisionsPerJourney, 1);
});
