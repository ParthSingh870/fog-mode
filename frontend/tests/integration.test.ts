import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApiHandler } from '../../backend/handlers/api';
import { createInMemoryRepos } from '../../backend/repositories/inMemoryRepo';
import { continuousMode, journeyApi } from '../src/api';
import { demo, prepare } from '../src/journey';
import { monitorJourney, type Check } from '../src/monitoring';
import { JourneyControls } from '../src/JourneyControls';

const signal = new AbortController().signal;
async function setup(t: TestContext) {
  const repos = createInMemoryRepos();
  const handle = createApiHandler({ repos });
  const paths: string[] = [];
  let token = '';
  const transport = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(url);
    paths.push(pathname);
    const headers = new Headers(init.headers);
    if (token) assert.ok(!url.includes(token) && !String(init.body).includes(token));
    if (pathname === '/journeys' || /^\/journeys\/[^/]+(\/(risk|history))?$/.test(pathname) || pathname === '/health')
      assert.ok(!headers.has('authorization'));
    else assert.ok(headers.get('authorization') === 'Bearer ' + token);
    const result = await handle({ path: pathname, httpMethod: init.method,
      headers: Object.fromEntries(headers), queryStringParameters: Object.fromEntries(searchParams),
      body: init.body as string });
    if (pathname === '/journeys') token = JSON.parse(result.body).token;
    return new Response(result.body, { status: result.statusCode });
  });
  const api = journeyApi('http://127.0.0.1:3001');
  const prepared = prepare(demo, 'SIMULATED');
  assert.ok('input' in prepared);
  const journey = await api.create(prepared.input, signal);
  assert.ok(token && !JSON.stringify(journey).includes(token));
  return { api, journey, repos, paths, transport, token };
}

test('real handler: header-only access, history, targeted ACK, stop and lifecycle', async t => {
  const { api, journey, repos, token } = await setup(t);
  assert.equal((await api.risk(journey, signal)).evaluation.dataLabel, 'SIMULATED');
  await assert.rejects(api.history({ ...journey }, signal), /access unavailable/);
  await assert.rejects(api.acknowledge(journey, signal, 'missing'), /Action unavailable/);
  const notificationKey = 'ESCALATION:ep_1:WATCH:1';
  await repos.notifications.claim({ journeyId: journey.journeyId, notificationKey, episode: 'ep_1',
    level: 'WATCH', channel: 'DASHBOARD', status: 'SENT', messageText: 'Watch the connection',
    createdAt: journey.createdAt, retryCount: 0, alertKind: 'ESCALATION', schemaVersion: 2 });
  const history = await api.history(journey, signal);
  assert.equal(history.notifications[0]?.notificationKey, notificationKey);
  const html = renderToStaticMarkup(createElement(JourneyControls, {
    api, journey, check: { history }, closed: false, busy: false, setBusy() {}, close() {},
  }));
  assert.match(html, /Got it/);
  assert.ok(!html.includes(token) && !html.includes(notificationKey));
  const result = await api.acknowledge(journey, signal, notificationKey);
  assert.equal(result.ack.ackedNotificationKey, notificationKey);
  assert.equal((await api.history(journey, signal)).status, 'ACTIVE');
  assert.equal(await api.stop(journey, signal), 'STOPPED_BY_USER');
  assert.equal((await api.history(journey, signal)).status, 'STOPPED_BY_USER');
  const ended = renderToStaticMarkup(createElement(JourneyControls, {
    api, journey, check: { history: await api.history(journey, signal) },
    closed: true, busy: false, setBusy() {}, close() {},
  }));
  assert.match(ended, /Monitoring ended/);
  assert.doesNotMatch(ended, /Monitoring continues|<button/);
});

test('reject credential echoes, unsafe API addresses and mismatched ACK responses', async t => {
  const { api, journey, token, transport } = await setup(t);
  const history = await api.history(journey, signal);
  const risk = await api.risk(journey, signal);
  const before = transport.mock.callCount();
  await assert.rejects(api.history(journey, signal, token), /inconsistent/);
  for (const url of ['/\\other-host', 'https://user@example.org', '/api?key=value']) {
    await assert.rejects(journeyApi(url).stalled(signal), /secure API/);
  }
  assert.equal(transport.mock.callCount(), before);
  transport.mock.mockImplementation(async () => Response.json({ ...history, nextCursor: token }));
  await assert.rejects(api.history(journey, signal), /inconsistent/);
  transport.mock.mockImplementation(async () => Response.json({ ...risk, explanation: { en: token } }));
  await assert.rejects(api.risk(journey, signal), /inconsistent/);
  transport.mock.mockImplementation(async () => Response.json({
    journeyId: journey.journeyId, updated: true, ack: { journeyId: journey.journeyId,
      ackedLevel: 'WATCH', ackedAt: journey.createdAt, ackedNotificationKey: 'different' },
  }));
  await assert.rejects(api.acknowledge(journey, signal, 'target'), /inconsistent/);
});

test('reject stale SAFE history, malformed lifecycle and wrong preset duration', async t => {
  const { api, journey, transport } = await setup(t);
  const page = await api.transitions(journey, signal);
  transport.mock.mockImplementation(async () => Response.json({ ...page, history: [{
    evaluatedAt: journey.createdAt, dataLabel: 'SIMULATED', level: 'SAFE', stale: true,
    decisionReason: 'STEADY_SAFE', alertDecision: 'NONE', notificationIntentStatus: 'NONE',
  }] }));
  await assert.rejects(api.transitions(journey, signal), /inconsistent/);
  transport.mock.mockImplementation(async () => Response.json({
    journeyId: journey.journeyId, status: ['STOPPED_BY_USER'], stopped: false,
  }));
  await assert.rejects(api.stop(journey, signal), /inconsistent/);
  const prepared = prepare(demo, 'SIMULATED');
  assert.ok('input' in prepared);
  transport.mock.mockImplementation(async () => Response.json({
    journeyId: journey.journeyId, journey: { ...journey, requiredTransferMinutes: 1 }, token: 'test-only',
  }));
  await assert.rejects(api.create(prepared.input, signal), /inconsistent/);
});

test('binding uses creation expiry, authenticated renewal, no rendered code or mock navigation', async t => {
  const { api, journey, paths, transport } = await setup(t);
  const initial = await api.telegram(journey, signal);
  assert.ok(initial.deadline > Date.now() && initial.deadline <= Date.now() + 900000);
  assert.equal(paths.length, 1);
  const renewed = await api.telegram(journey, signal);
  assert.ok(paths.at(-1)?.endsWith('/telegram/link'));
  assert.ok(!JSON.stringify(renewed).includes('start='));
  const link = { journeyId: journey.journeyId, expiresInSeconds: 900,
    expiresAt: new Date(Date.now() + 900000).toISOString(), telegramDeepLink: 'https://t.me/demo?start=test' };
  transport.mock.mockImplementation(async () => Response.json({ ...link, mock: true }));
  const mock = await api.telegram(journey, signal);
  assert.equal(mock.mock, true);
  mock.open();
  transport.mock.mockImplementation(async () => Response.json({ ...link, telegramDeepLink: 'https://t.me.example.org/demo?start=test' }));
  await assert.rejects(api.telegram(journey, signal), /inconsistent/);
  transport.mock.mockImplementation(async () => Response.json({ ...link, expiresAt: journey.createdAt }));
  await assert.rejects(api.telegram(journey, signal), /expired/);
});

test('mode settings fail closed and fixed checks never poll protected routes', async t => {
  assert.equal(continuousMode('SIMULATED'), false);
  assert.equal(continuousMode('SIMULATED', 'continuous'), true);
  assert.equal(continuousMode('LIVE'), true);
  assert.throws(() => continuousMode('RECORDED', 'continuous'));
  assert.throws(() => continuousMode('LIVE', 'fixed'));
  assert.ok('errors' in prepare({ ...demo, trainBNumber: demo.trainANumber }, 'SIMULATED'));
  const { api, journey, paths } = await setup(t);
  const cancel = monitorJourney(api, journey, false, () => {}, 1);
  await wait(25);
  cancel();
  assert.equal(paths.length, 2);
});

test('no overlap during slow reads; estimated miss continues until server closure', async t => {
  const { api, journey } = await setup(t);
  const risk = await api.risk(journey, signal);
  let pending = 0;
  let peak = 0;
  const checks: Check[] = [];
  const cancel = monitorJourney({ ...api, async risk() {
    peak = Math.max(peak, ++pending);
    await wait(8);
    pending--;
    return { ...risk, evaluation: { ...risk.evaluation, level: 'MISSED', missedCertainty: 'ESTIMATED' } };
  }, async history() {
    return { ...await api.history(journey, signal), status: checks.length ? 'COMPLETED_OUTCOME_UNKNOWN' : 'ACTIVE' };
  } }, journey, true, check => checks.push(check), 1);
  t.after(cancel);
  await wait(100);
  assert.equal(peak, 1);
  assert.deepEqual(checks.map(c => c.history?.status), ['ACTIVE', 'COMPLETED_OUTCOME_UNKNOWN']);
});

test('cleanup aborts in-flight checks; errors never disclose server details', async t => {
  const { api, journey, transport } = await setup(t);
  transport.mock.mockImplementation(async () => new Response('private diagnostics', { status: 401 }));
  await assert.rejects(api.history(journey, signal), /access expired/);
  let aborted = false;
  let published = false;
  const cancel = monitorJourney({ ...api, async risk(_, s) {
    s.addEventListener('abort', () => { aborted = true; });
    throw new Error('private diagnostics');
  } }, journey, true, () => { published = true; }, 1);
  cancel();
  await wait(10);
  assert.ok(aborted && !published);
});
