import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApiHandler } from '../../backend/handlers/api';
import { createInMemoryRepos } from '../../backend/repositories/inMemoryRepo';
import { continuousDemo, demo, prepare } from '../src/journey';
import { journeyApi, type PublicJourneySummary } from '../src/api';
import { searchEligible, superseded, validAlternatives, type Alternatives } from '../src/alternatives';
import { AlternativesPanel, Results } from '../src/AlternativesPanel';
import { Setup } from '../src/Setup';
import type { RiskEvaluation } from '../../shared/types';

const signal = new AbortController().signal;
const at = (time: string) => '2026-12-17T' + time + ':00+05:30';
const copy = { en: 'Transfer fits the timetable.', hinglish: 'Samay hai.' };
const seatDisclaimer = 'Seat availability not verified. Book on the official railway platform.';
function response(j: PublicJourneySummary): Alternatives {
  return {
    journeyId: j.journeyId, availability: 'OK', dataLabel: 'SIMULATED', reasonCode: null, message: copy,
    retrospective: false, evaluatedAt: at('20:00'), fetchedAt: at('19:58'), cachedAt: at('19:58'),
    cacheAgeSeconds: 120, seatDisclaimer,
    basis: { fromStation: 'PNBE', toStation: 'NDLS', boardingDate: '2026-12-17', anchor: 'ETA_A',
      anchorAt: at('20:30'), anchorProvenance: 'predicted', requiredTransferMinutes: 25,
      anchorBufferMinutes: 3, horizonBufferMinutes: 1.5, warnings: [], earliestFeasibleDepartureAt: at('20:55'),
      horizonUntil: '2026-12-18T08:00:00+05:30' },
    counts: { candidates: 1, listed: 1, departedOrCancelled: 0, infeasible: 0, invalid: 0, excluded: 0 },
    alternatives: [{ rank: 1, trainName: 'Fictional Express', trainNumber: '99111', departureAt: at('22:00'),
      dataLabel: 'SIMULATED', marginTier: 'SAFE', marginMinutes: 65, bufferMinutes: 19.5,
      pessimisticMarginMinutes: 45.5, provenance: 'scheduled', reasons: ['MARGIN_SAFE','DEPARTURE_SCHEDULE_ONLY'],
      explanation: copy, seatDisclaimer }],
  };
}
const render = (result: Alternatives) => renderToStaticMarkup(createElement(Results, { result }));

async function session(t: TestContext) {
  const handler = createApiHandler({ repos: createInMemoryRepos() });
  const api = journeyApi('http://127.0.0.1:3001');
  const input = prepare({ ...demo, destinationStation: ' ndls ' }, 'SIMULATED');
  assert.ok('input' in input);
  let token = '';
  const transport = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const created = await handler({ path: '/journeys', httpMethod: 'POST', body: String(init.body) });
    token = JSON.parse(created.body).token;
    return new Response(created.body, { status: created.statusCode });
  });
  const j = await api.create(input.input, signal);
  return { api, j, transport, token, r: response(j), input:input.input };
}

test('destination is optional, normalized, distinct and enabled only for configured monitoring', () => {
  const values = continuousDemo(new Date('2026-12-17'), true);
  assert.equal(values.destinationStation, 'NDLS');
  for (const destinationStation of [' pnbe ', 'A', 'A/B', 'ND LS', 'ABC12345678'])
    assert.ok('errors' in prepare({ ...values, destinationStation }, 'SIMULATED'));
  const p = prepare({ ...values, destinationStation: ' ndLs ', profilePreset: 'custom', customMinutes: '32',
    trainBDate: '2026-12-18' }, 'SIMULATED');
  assert.ok('input' in p);
  assert.equal(p.input.destinationStation, 'NDLS');
  assert.equal(p.input.requiredTransferMinutes, 32);
  const fixed = prepare(demo, 'SIMULATED');
  assert.ok('input' in fixed && !('destinationStation' in fixed.input));
  const setup = (continuous: boolean) => renderToStaticMarkup(createElement(Setup, { values, continuous,
    alternatives: true, mode:'SIMULATED', active:false, pending:false, failure:'', update() {}, submit() {} }));
  assert.match(setup(true), /Destination code \(optional\)/);
  assert.doesNotMatch(setup(false), /Destination code/);
});

test('authenticated GET only on demand; scheduled backups are qualified, arrival may be unavailable', async t => {
  const { api,j,transport,token,r } = await session(t);
  transport.mock.mockImplementation(async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, '/journeys/' + j.journeyId + '/alternatives');
    assert.equal(new URL(url).search, '');
    assert.equal(init.method, 'GET');
    assert.ok(new Headers(init.headers).get('authorization') === 'Bearer ' + token);
    return Response.json(r);
  });
  const html = render(await api.alternatives(j, signal));
  assert.match(html, /Timetable only/);
  assert.match(html, /Time unavailable/);
  assert.match(html, /Seat availability not verified/);
  assert.match(html, /120 s/);
  assert.ok(!html.includes(token));
  assert.equal(transport.mock.callCount(), 2);
  await assert.rejects(api.alternatives({ ...j }, signal), /access unavailable/);
});

test('reject cross-journey, credential echo, malformed timings, cache, ranks, route and label', async t => {
  const { api,j,transport,token,r } = await session(t);
  const option = r.alternatives[0]!;
  for (const change of [{ journeyId:'other' }, { dataLabel:'LIVE' }, { message: { ...copy, en: token } },
    { availability:'NO_TRAINS_FOUND' }, { availability:'BAD' }, { alternatives:[] }, { cacheAgeSeconds:10 },
    { basis: { ...r.basis, toStation:'XYZ' } }, { basis: { ...r.basis, requiredTransferMinutes:20 } },
    ...[{ rank:2 }, { provenance:'observed' }, { provenance:'guess' }, { dataLabel:'LIVE' },
      { trainName:token }, { departureAt:at('19:59') }, { arrivalAtDestination:at('21:00') },
      { arrivalProvenance:'scheduled' }, { bufferMinutes:-1 }, { marginTier:'CRITICAL' }]
      .map(o => ({ alternatives:[{ ...option, ...o }] }))]) {
    transport.mock.mockImplementation(async () => Response.json({ ...r,...change }));
    await assert.rejects(api.alternatives(j, signal), /inconsistent/);
  }
});

test('all six empty statuses remain distinct; partial search and expired eligibility are explicit', async t => {
  const { j,r } = await session(t);
  const states = { NO_DESTINATION:/destination is needed/, NOT_ELIGIBLE:/no longer available/,
    BUDGET_PROTECTED:/allowance/, NO_TRAINS_FOUND:/No trains found/, NO_FEASIBLE_OPTIONS:/none met/,
    UPSTREAM_UNAVAILABLE:/could not verify/ };
  for (const availability of Object.keys(states) as (keyof typeof states)[]) {
    const searched = availability.startsWith('NO_') && availability !== 'NO_DESTINATION';
    const result = { ...r, availability, reasonCode:availability, alternatives:[],
      ...(searched ? { counts:{ ...r.counts!, listed:0, candidates:availability === 'NO_TRAINS_FOUND' ? 0 : 1 },
        partialCoverage:true, unsearchedDates:['2026-12-18'] } :
        { basis:null, counts:null, fetchedAt:null, cachedAt:null, cacheAgeSeconds:null }) };
    assert.ok(validAlternatives(result,j));
    assert.match(render(result), states[availability]);
    if (searched) assert.match(render(result), /Not checked: 2026-12-18/);
    if (availability === 'NOT_ELIGIBLE') assert.match(render({ ...result, reasonCode:'TERMINAL_WINDOW_EXPIRED' }), /180-minute/);
  }
});

test('predicted next-day departure, destination provenance and invalidation at newer assessment', async t => {
  const { j,r } = await session(t);
  Object.assign(r.alternatives[0]!, { departureAt:'2026-12-18T00:05:00+05:30', provenance:'predicted',
    marginMinutes:190, bufferMinutes:7.5, pessimisticMarginMinutes:182.5,
    arrivalAtDestination:'2026-12-18T06:00:00+05:30', arrivalProvenance:'derived', reasons:['MARGIN_SAFE','DEPARTURE_PREDICTED'] });
  assert.ok(validAlternatives(r,j));
  assert.match(render(r), /18 Dec 2026, 00:05 IST/);
  assert.match(render(r), /derived/);
  assert.doesNotMatch(render(r), /Timetable only/);
  assert.equal(superseded(r, { evaluatedAt:at('20:01') } as RiskEvaluation), true);
  assert.equal(superseded(r, { evaluatedAt:at('20:00') } as RiskEvaluation), false);
});

test('single flight, abort even with late transport response, no automatic retry and cooldown', async t => {
  const { api,j,r,transport } = await session(t);
  let finish!: (r: Response) => void;
  transport.mock.mockImplementation(() => new Promise<Response>(resolve => { finish = resolve; }));
  const controller = new AbortController();
  const pending = api.alternatives(j, controller.signal);
  await assert.rejects(api.alternatives(j,signal), /recently/);
  controller.abort();
  finish(Response.json(r));
  await assert.rejects(pending, { name:'AbortError' });
  transport.mock.mockImplementation(async () => new Response('sensitive diagnostic',{status:503}));
  await assert.rejects(api.alternatives(j, signal), /unavailable/);
  assert.equal(transport.mock.callCount(),3);
  transport.mock.mockImplementation(async () => Response.json({ ...r, availability:'UPSTREAM_UNAVAILABLE',
    reasonCode:'REFRESH_COOLDOWN_ACTIVE', refreshCooldownActive:true, alternatives:[], basis:null, counts:null,
    fetchedAt:null, cachedAt:null, cacheAgeSeconds:null }));
  assert.match(render(await api.alternatives(j,signal)), /Please wait/);
  assert.ok(api.refreshDelay(j)>0);
  await assert.rejects(api.alternatives(j,signal), /recently/);
  assert.equal(transport.mock.callCount(),4);
});

test('recovery and stop remove search; confirmed miss permits server eligibility check without polling', async t => {
  const { api,j,transport } = await session(t);
  for (const level of ['SAFE','WATCH','UNKNOWN','AT_RISK','CRITICAL','MISSED'] as const)
    assert.equal(searchEligible('ACTIVE', { level } as RiskEvaluation), ['AT_RISK','CRITICAL','MISSED'].includes(level));
  for (const status of ['STOPPED','STOPPED_BY_USER','RESOLVED_MADE','COMPLETED_OUTCOME_UNKNOWN'] as const)
    assert.equal(searchEligible(status), false);
  const panel = (journey: PublicJourneySummary) => renderToStaticMarkup(createElement(AlternativesPanel,
    { api,journey,status:'RESOLVED_MISSED_CONFIRMED',busy:false }));
  assert.match(panel(j), /View alternative trains/);
  assert.match(panel({ ...j,destinationStation:undefined }), /new journey/);
  assert.equal(panel({ ...j,dataMode:'RECORDED' }), '');
  assert.equal(transport.mock.callCount(),1);
  transport.mock.mockImplementation(async () => Response.json({ journeyId:j.journeyId,status:'STOPPED_BY_USER',stopped:true }));
  await api.stop(j,signal);
  await assert.rejects(api.alternatives(j,signal), /closed/);
});

test('a new journey can search while the old journey is being cancelled', async t => {
  const { api,j,transport,input,r } = await session(t);
  const second = await api.create(input, signal);
  assert.notEqual(j.journeyId, second.journeyId);
  let release!: (response: Response) => void;
  transport.mock.mockImplementation(async (url: string) => url.includes(j.journeyId)
    ? new Promise<Response>(resolve => { release = resolve; }) : Response.json(response(second)));
  const previous = new AbortController();
  const first = api.alternatives(j, previous.signal);
  previous.abort();
  assert.equal((await api.alternatives(second, signal)).journeyId, second.journeyId);
  release(Response.json(r));
  await assert.rejects(first, { name:'AbortError' });
});

test('after arrival, preserve server NOW anchor and tight tier without reranking', async t => {
  const { r,j } = await session(t);
  Object.assign(r.basis!, { anchor:'NOW', anchorAt:r.evaluatedAt, anchorProvenance:'observed',
    earliestFeasibleDepartureAt:at('20:25'), anchorBufferMinutes:0, horizonBufferMinutes:0,
    warnings:['TRAIN_A_ALREADY_ARRIVED'] });
  Object.assign(r.alternatives[0]!, { departureAt:at('20:30'), marginMinutes:5, bufferMinutes:15,
    pessimisticMarginMinutes:-10, marginTier:'AT_RISK',
    reasons:['MARGIN_TIGHT','MARGIN_ONLY_WITHOUT_BUFFER','DEPARTURE_SCHEDULE_ONLY'] });
  assert.ok(validAlternatives(r,j));
  assert.match(render(r), /Full transfer allowance from search time/);
  assert.match(render(r), /10 min short after buffer/);
  assert.match(render(r), /AT RISK/);
});
