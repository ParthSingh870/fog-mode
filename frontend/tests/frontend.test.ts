import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDemoHandler } from '../dev/demo';
import { demo, prepare, type FormValues } from '../src/journey';
import { describeError, isConfirmedMiss, journeyApi, readMode } from '../src/api';
import { buildExplanation, evaluate } from '../../shared/engine';
import { Assessment, RiskHistory } from '../src/Monitor';
import { JourneyControls } from '../src/JourneyControls';
import type { Check } from '../src/monitoring';
import { PROFILE_MINUTES } from '../../shared/types';

const api = journeyApi('http://localhost');
const signal = new AbortController().signal;

function input(overrides: Partial<FormValues> = {}) {
  const result = prepare({ ...demo, ...overrides }, 'SIMULATED');
  assert.ok('input' in result);
  return result.input;
}

test('trim codes, preserve leading zeros, leave preset minutes to the service', () => {
  const data = input({ trainANumber: ' 01234 ', interchangeStation: ' pnbe ' });
  assert.equal(data.trainANumber, '01234');
  assert.equal(data.interchangeStation, 'PNBE');
  assert.equal(data.dataMode, 'SIMULATED');
  assert.equal('requiredTransferMinutes' in data, false);
});

test('reject malformed details and impossible dates, allow different train start dates', () => {
  const result = prepare({ ...demo, trainANumber: '12', trainBNumber: 'wrong', trainADate: '2026-02-29',
    trainBDate: '', interchangeStation: '?' }, 'SIMULATED');
  assert.ok('errors' in result);
  assert.equal(Object.keys(result.errors).length, 5);
  assert.equal(input({ trainADate: '2026-12-16' }).trainADate, '2026-12-16');
});

test('custom minutes are whole numbers in the API range', () => {
  for (const customMinutes of ['', '0', '241', '-1', '1.1', '2e1']) {
    assert.ok('errors' in prepare({ ...demo, profilePreset: 'custom', customMinutes }, 'SIMULATED'));
  }
  for (const customMinutes of ['1', '240']) {
    assert.equal(input({ profilePreset: 'custom', customMinutes }).requiredTransferMinutes, Number(customMinutes));
  }
});

test('explicit modes are preserved; invalid config never silently switches to simulation', () => {
  assert.equal(readMode(undefined), 'SIMULATED');
  for (const mode of ['LIVE', 'RECORDED', 'SIMULATED'] as const) assert.equal(readMode(mode), mode);
  assert.throws(() => readMode('live'));
});

// Only replace HTTP transport: the actual API router, repositories, scenario and evaluator run.
async function handlerTransport() {
  const handler = await createDemoHandler();
  return async (url: string | URL | Request, init?: RequestInit) => {
    const result = await handler({
      httpMethod: init?.method,
      path: new URL(String(url)).pathname,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    return new Response(result.body, { status: result.statusCode });
  };
}

test('demo handler → adapter → passenger view separates post-arrival time and gap', async t => {
  t.mock.method(globalThis, 'fetch', await handlerTransport());
  const j = await api.create(input(), signal);
  assert.equal('token' in j, false);
  assert.equal('telegramDeepLink' in j, false);
  assert.equal(j.requiredTransferMinutes, PROFILE_MINUTES.luggage);
  const result = await api.risk(j, signal);
  assert.equal(result.evaluation.level, 'AT_RISK');
  // 16:50 arrival, 16:59 check, 17:21 prediction. Gap less luggage and buffer = 3.
  assert.equal(Date.parse(result.evaluation.evaluatedAt), Date.parse('2026-12-17T16:59:00+05:30'));
  assert.equal(result.evaluation.elapsedSinceArrivalMinutes, 9);
  assert.equal(result.evaluation.pessimisticMarginMinutes, 3);
  assert.equal(result.evaluation.timeUntilDepartureMinutes, 22);
  const html = renderToStaticMarkup(createElement(Assessment, { journey: j, result }));
  for (const expected of ['SIMULATED', 'Connection at risk', 'Until expected departure', '22 min',
    '25 min', 'Original gap: 31 min', 'Observed', 'Predicted', '17:21']) {
    assert.ok(html.includes(expected), expected);
  }
});

test('custom profile reaches the engine; unseeded dates return UNKNOWN, not a fake result', async t => {
  t.mock.method(globalThis, 'fetch', await handlerTransport());
  const j = await api.create(input({ profilePreset: 'custom', customMinutes: '40' }), signal);
  assert.equal(j.requiredTransferMinutes, 40);
  const { evaluation } = await api.risk(j, signal);
  assert.equal(evaluation.marginMinutes, 31 - 40);
  assert.equal(evaluation.pessimisticMarginMinutes, -12);
  assert.equal(evaluation.level, 'CRITICAL');
  const other = await api.create(input({ trainBDate: '2026-12-18' }), signal);
  const result = await api.risk(other, signal);
  assert.equal(result.evaluation.level, 'UNKNOWN');
  assert.match(renderToStaticMarkup(createElement(Assessment, { journey: other, result })), /No complete simulation/);
});

test('only an observed missed connection ends checks; estimates retain cautious wording', async t => {
  const transport = await handlerTransport();
  let body: unknown;
  t.mock.method(globalThis, 'fetch', (...args: Parameters<typeof transport>) =>
    body ? Response.json(body) : transport(...args));
  const j = await api.create(input(), signal);
  const now = '2026-12-17T16:59:00+05:30';
  const common = { sourceUpdatedAt: now, fetchedAt: now, label: 'SIMULATED', source: 'simulated' } as const;
  for (const provenance of ['predicted', 'derived', 'observed'] as const) {
    const evaluation = evaluate({
      ...j, now,
      trainA: { ...common, trainNumber: j.trainANumber, startDate: j.trainADate, calls: [
        { stationCode: j.interchangeStation, arrival: { at: '2026-12-17T16:56:00+05:30', provenance } },
      ] },
      trainB: { ...common, trainNumber: j.trainBNumber, startDate: j.trainBDate, calls: [
        { stationCode: j.interchangeStation, departure: { at: '2026-12-17T16:54:00+05:30', provenance: 'observed' } },
      ] },
    });
    body = { journeyId: j.journeyId, evaluation, explanation: buildExplanation({ ...j, evaluation }) };
    const result = await api.risk(j, signal);
    assert.equal(result.evaluation.level, 'MISSED');
    assert.equal(isConfirmedMiss(result.evaluation), provenance === 'observed');
    const html = renderToStaticMarkup(createElement(Assessment, { journey: j, result }));
    assert.match(html, provenance === 'observed' ? /2 min before your incoming train/ : /may have been missed/);
    body = { journeyId: j.journeyId, evaluation: { ...evaluation, missedCertainty: undefined },
      explanation: result.explanation };
    await assert.rejects(api.risk(j, signal), /incomplete or inconsistent/);
  }
});

test('mode or journey mixups, stale positive verdicts and incomplete payloads fail closed', async t => {
  const transport = await handlerTransport();
  let corrupt: unknown;
  t.mock.method(globalThis, 'fetch', (...args: Parameters<typeof transport>) =>
    corrupt ? Response.json(corrupt) : transport(...args));
  const j = await api.create(input(), signal);
  const result = await api.risk(j, signal);
  for (const change of [{ dataLabel: 'LIVE' }, { stale: true }, { ageMinutesA: undefined },
    { level: 'SAFE', etaA: undefined }, { etdB: { at: 'invalid' } }, { level: 'NEW' }]) {
    corrupt = { ...result, evaluation: { ...result.evaluation, ...change } };
    await assert.rejects(api.risk(j, signal), /incomplete or inconsistent/);
  }
  corrupt = { ...result, journeyId: 'another' };
  await assert.rejects(api.risk(j, signal), /incomplete or inconsistent/);
});

test('missing data cannot appear fresh or safe in the monitor', async t => {
  t.mock.method(globalThis, 'fetch', await handlerTransport());
  const j = await api.create(input({ trainANumber: '12345', trainBNumber: '12346' }), signal);
  const result = await api.risk(j, signal);
  const html = renderToStaticMarkup(createElement(Assessment, { journey: j, result }));
  assert.match(html, /Connection uncertain/);
  assert.match(html, /Unavailable/);
  assert.match(html, /Update age at check: unknown/);
  assert.doesNotMatch(html, /comfortable/);
});

test('no automatic retry, raw server errors or invalid JSON disclosed', async t => {
  let failure = new Response('internal diagnostic', { status: 500 });
  const fetch = t.mock.method(globalThis, 'fetch', async () => failure);
  await assert.rejects(api.create(input(), signal), /unavailable/);
  assert.equal(fetch.mock.calls.length, 1);
  failure = new Response('not JSON');
  await assert.rejects(api.create(input(), signal), /incomplete or inconsistent/);
  assert.doesNotMatch(describeError(new Error('internal diagnostic')), /internal diagnostic/);
});

test('timeouts and caller cancellation interrupt pending requests', async t => {
  t.mock.method(globalThis, 'fetch', (_url: unknown, init: RequestInit) => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error('not interrupted')), 1000);
    init.signal!.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal!.reason);
    });
  }));
  await assert.rejects(journeyApi('/api', 10).create(input(), signal), /timed out/);
  const controller = new AbortController();
  const pending = api.create(input(), controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('B7 post-arrival SAFE with 2 min remaining avoids green SAFE verdict while preserving evaluated risk', async t => {
  t.mock.method(globalThis, 'fetch', await handlerTransport());
  const j = await api.create(input(), signal);
  const now = '2026-12-17T17:58:00+05:30';
  const common = { sourceUpdatedAt: now, fetchedAt: now, label: 'SIMULATED', source: 'simulated' } as const;
  const evaluation = evaluate({
    ...j, now,
    trainA: { ...common, trainNumber: j.trainANumber, startDate: j.trainADate, calls: [
      { stationCode: j.interchangeStation, arrival: { at: '2026-12-17T17:00:00+05:30', provenance: 'observed' } },
    ] },
    trainB: { ...common, trainNumber: j.trainBNumber, startDate: j.trainBDate, calls: [
      { stationCode: j.interchangeStation, departure: { at: '2026-12-17T18:00:00+05:30', provenance: 'predicted' } },
    ] },
  });
  assert.equal(evaluation.level, 'SAFE');
  assert.equal(evaluation.transferState, 'ARRIVED_PROGRESS_UNKNOWN');
  assert.equal(evaluation.timeUntilDepartureMinutes, 2);
  const result = { journeyId: j.journeyId, evaluation, explanation: buildExplanation({ ...j, evaluation }) };
  const html = renderToStaticMarkup(createElement(Assessment, {
    journey: j, result, continuous: true, confirmed: 'SAFE',
  }));
  assert.match(html, /class="panel verdict WATCH"/);
  assert.doesNotMatch(html, /class="panel verdict SAFE"/);
  assert.match(html, /Departure approaching/);
  assert.match(html, /2 min until expected departure\./);
  assert.match(html, /Your transfer progress is unknown\. Check your platform and connecting train status now\./);
  assert.match(html, /Evaluated risk is SAFE based on the original transfer gap \(60 min\)/);
  assert.match(html, /<details class="verdict-details"><summary>/);
  assert.match(html, /risk-badge risk-SAFE/);
  assert.match(html, /Evaluated risk: SAFE/);
  assert.match(html, /Confirmed alert level: SAFE/);
  assert.match(html, /Original gap margin/);
  assert.doesNotMatch(html, /comfortable|before you transfer|Remaining margin|Available gap|running|boarded/i);

  // Defensive check: contradictory legacy explanation is overridden narrowly without mutating ev.level
  const badHtml = renderToStaticMarkup(createElement(Assessment, {
    journey: j,
    result: { ...result, explanation: { en: '[SIMULATED] You have 60 min; Connection looks comfortable right now.', hinglish: '' } },
  }));
  assert.doesNotMatch(badHtml, /comfortable|You have 60 min/i);
  assert.match(badHtml, /2 min until expected departure\. Your transfer progress is unknown\./);

  // Observed departure with unknown outcome stays cautious
  const depEval = evaluate({
    ...j, now: '2026-12-17T18:02:00+05:30',
    trainA: { ...common, sourceUpdatedAt: '2026-12-17T18:02:00+05:30', fetchedAt: '2026-12-17T18:02:00+05:30',
      trainNumber: j.trainANumber, startDate: j.trainADate, calls: [
        { stationCode: j.interchangeStation, arrival: { at: '2026-12-17T17:00:00+05:30', provenance: 'observed' } },
      ] },
    trainB: { ...common, sourceUpdatedAt: '2026-12-17T18:02:00+05:30', fetchedAt: '2026-12-17T18:02:00+05:30',
      trainNumber: j.trainBNumber, startDate: j.trainBDate, calls: [
        { stationCode: j.interchangeStation, departure: { at: '2026-12-17T18:00:00+05:30', provenance: 'observed' } },
      ] },
  });
  const depHtml = renderToStaticMarkup(createElement(Assessment, {
    journey: j, result: { journeyId: j.journeyId, evaluation: depEval, explanation: buildExplanation({ ...j, evaluation: depEval }) },
  }));
  assert.match(depHtml, /class="panel verdict UNKNOWN"/);
  assert.match(depHtml, /Departure observed · boarding unknown/);
  assert.match(depHtml, /Train times alone cannot tell us whether you boarded\./);
});

test('WATCH-level RECOVERY is validated, displayed without implying SAFE, and not ACK-eligible', async t => {
  const transport = await handlerTransport();
  let mockNotifications: unknown;
  t.mock.method(globalThis, 'fetch', (url: string | URL | Request, init?: RequestInit) =>
    String(url).includes('/notifications') && mockNotifications
      ? Response.json(mockNotifications)
      : transport(url, init));
  const j = await api.create(input(), signal);
  const at = '2026-12-17T17:10:00+05:30';
  mockNotifications = {
    journeyId: j.journeyId,
    status: 'ACTIVE',
    notifications: [{
      journeyId: j.journeyId,
      level: 'WATCH',
      episode: 'ep_1',
      notificationKey: 'RECOVERY:ep_1:WATCH:1',
      alertKind: 'RECOVERY',
      status: 'SENT',
      channel: 'DASHBOARD',
      messageText: 'Improved but still tight',
      createdAt: at,
      retryCount: 0,
    }],
    dashboardNotifications: [{
      journeyId: j.journeyId,
      notificationKey: 'RECOVERY:ep_1:WATCH:1',
      episode: 'ep_1',
      level: 'WATCH',
      alertKind: 'RECOVERY',
      messageText: '[SIMULATED] Improved since earlier warning. The transfer is still tight.',
      availableAt: at,
      channel: 'DASHBOARD',
      externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A',
    }],
  };
  const page = await api.history(j, signal);
  assert.equal(page.notifications[0]?.alertKind, 'RECOVERY');
  assert.equal(page.notifications[0]?.level, 'WATCH');
  const check: Check = {
    history: page,
    transitions: {
      journeyId: j.journeyId,
      status: 'ACTIVE',
      dataMode: 'SIMULATED',
      history: [{
        evaluatedAt: at,
        level: 'WATCH',
        missedCertainty: null,
        transferState: 'ARRIVED_PROGRESS_UNKNOWN',
        connectionGapMinutes: 40,
        availableMinutes: 40,
        timeUntilDepartureMinutes: 30,
        marginMinutes: 15,
        totalBufferMinutes: 3,
        pessimisticMarginMinutes: 12,
        reasons: ['TRANSFER_PROGRESS_UNKNOWN', 'WATCH_BUFFER_TIGHT'],
        dataLabel: 'SIMULATED',
        stale: false,
        decisionReason: 'CONFIRMED_IMPROVEMENT_TO_WATCH',
        alertDecision: 'INTENT_TRIGGERED',
        notificationIntentStatus: 'PERSISTED_CLAIMED',
        notified: false,
      }],
      notifications: [],
    },
  };
  const controlsHtml = renderToStaticMarkup(createElement(JourneyControls, {
    api, journey: j, check, closed: false, busy: false, setBusy() {}, close() {}, section: 'notifications',
  }));
  assert.match(controlsHtml, /risk-badge risk-WATCH/);
  assert.match(controlsHtml, /WATCH · Improved · still tight/);
  assert.match(controlsHtml, /still tight/);
  assert.doesNotMatch(controlsHtml, /Got it|risk-SAFE/);

  const historyHtml = renderToStaticMarkup(createElement(RiskHistory, { check, mode: 'SIMULATED' }));
  assert.match(historyHtml, /Improved to WATCH\. Transfer is still tight\./);

  // Invalid alertKind still fails closed
  mockNotifications = {
    ...(mockNotifications as object),
    notifications: [{ ...((mockNotifications as { notifications: object[] }).notifications[0]), alertKind: 'BOGUS_KIND' }],
  };
  await assert.rejects(api.history(j, signal), /incomplete or inconsistent/);
});

test('B7.6B API validates projectedAt chronology, assessmentAgeMinutes, lastCheckedAt and history pagination', async t => {
  const transport = await handlerTransport();
  let override: { kind: 'risk' | 'summary' | 'history'; body: unknown } | undefined;
  t.mock.method(globalThis, 'fetch', (url: string | URL | Request, init?: RequestInit) => {
    const p = new URL(String(url)).pathname;
    if (override?.kind === 'risk' && p.endsWith('/risk')) return Response.json(override.body);
    if (override?.kind === 'summary' && /\/journeys\/[^/]+$/.test(p)) return Response.json(override.body);
    if (override?.kind === 'history' && p.endsWith('/history')) return Response.json(override.body);
    return transport(url, init);
  });
  const j = await api.create(input(), signal);
  const base = await api.risk(j, signal);
  const later = new Date(Date.parse(base.evaluation.evaluatedAt) + 60_000).toISOString();
  const earlier = new Date(Date.parse(base.evaluation.evaluatedAt) - 60_000).toISOString();

  // Valid projection & assessment age metadata accepted.
  override = {
    kind: 'risk',
    body: {
      ...base,
      evaluation: {
        ...base.evaluation,
        projectedAt: later,
        assessmentAgeMinutesA: 0,
        assessmentAgeMinutesB: 0,
      },
    },
  };
  assert.equal((await api.risk(j, signal)).evaluation.projectedAt, later);

  // Malformed projectedAt, projectedAt < evaluatedAt, and negative assessmentAgeMinutes rejected.
  for (const bad of [
    { projectedAt: 'not-a-date' },
    { projectedAt: earlier },
    { assessmentAgeMinutesA: -1 },
    { assessmentAgeMinutesB: -0.5 },
  ]) {
    override = { kind: 'risk', body: { ...base, evaluation: { ...base.evaluation, ...bad } } };
    await assert.rejects(api.risk(j, signal), /incomplete or inconsistent/);
  }

  // Optional historyHasMore / historyNextCursor validated cleanly.
  const baseHistory = {
    journeyId: j.journeyId,
    status: 'ACTIVE',
    dataMode: 'SIMULATED',
    history: [],
    notifications: [],
  };
  override = { kind: 'history', body: { ...baseHistory, historyHasMore: true, historyNextCursor: 'cur_123' } };
  const page = await api.transitions(j, signal);
  assert.equal(page.historyHasMore, true);
  assert.equal(page.historyNextCursor, 'cur_123');
  override = { kind: 'history', body: { ...baseHistory, historyHasMore: 'yes' } };
  await assert.rejects(api.transitions(j, signal), /incomplete or inconsistent/);
  override = { kind: 'history', body: { ...baseHistory, historyNextCursor: '  ' } };
  await assert.rejects(api.transitions(j, signal), /incomplete or inconsistent/);
  // Legacy history response without pagination fields still accepted.
  override = { kind: 'history', body: baseHistory };
  assert.equal((await api.transitions(j, signal)).historyHasMore, undefined);
});

test('risk history distinguishes an empty page from incomplete history', () => {
  const empty = renderToStaticMarkup(createElement(RiskHistory, {
    check: { transitions: {
      journeyId: 'journey', status: 'ACTIVE', dataMode: 'SIMULATED', history: [],
      notifications: [],
    } },
    mode: 'SIMULATED',
  }));
  assert.match(empty, /Waiting for the first monitoring check/);

  const incomplete = renderToStaticMarkup(createElement(RiskHistory, {
    check: { transitions: {
      journeyId: 'journey', status: 'ACTIVE', dataMode: 'SIMULATED', history: [],
      historyHasMore: true, historyNextCursor: 'older', notifications: [],
    } },
    mode: 'SIMULATED',
  }));
  assert.match(incomplete, /Additional records may be available/);
  assert.doesNotMatch(incomplete, /Waiting for the first monitoring check/);
});
