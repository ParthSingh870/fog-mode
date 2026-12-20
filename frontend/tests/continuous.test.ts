import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { startDevStack } from '../../backend/dev/devStack';
import { createInMemoryRepos } from '../../backend/repositories/inMemoryRepo';
import { getJourneyHistory, getJourneyRisk, getJourneySummary, createJourney } from '../../backend/services/journeyService';
import { PROFILE_MINUTES, type RiskEvaluation } from '../../shared/types';
import type { TrainSnapshot } from '../../shared/types';
import { evaluate } from '../../shared/engine/evaluate';
import type { PublicJourneyDetailResult } from '../../backend/services/journeyService';
import { journeyApi, type JourneyRiskResult } from '../src/api';
import { continuousDemo, demo, prepare } from '../src/journey';
import { monitorJourney, readRecords, reconcile, type Check } from '../src/monitoring';
import { Assessment, Monitor, RiskHistory } from '../src/Monitor';
import { JourneyControls } from '../src/JourneyControls';
import { simulatedScenarios } from '../dev/replayScenarios';

const signal = new AbortController().signal;
const initial = '2026-01-04T23:55:00+05:30';
async function stackFor(t: TestContext, automatic = false) {
  const stack = await startDevStack({ port: 0, initialSimNowIso: initial,
    autoStartLoop: automatic, tickIntervalMs: 65 });
  t.after(() => stack.stop());
  const api = journeyApi(stack.url, 3000);
  const prepared = prepare(continuousDemo(new Date(initial)), 'SIMULATED');
  assert.ok('input' in prepared);
  const journey = await api.create(prepared.input, signal);
  return { api, journey, stack, input: prepared.input };
}

test('B1 automatic loop: polling catches intervening checks, dashboard ACK, bounded clock and stop', async t => {
  const { api, journey, stack } = await stackFor(t, true);
  const snapshots: Check[] = [];
  const cancel = monitorJourney(api, journey, true, check => snapshots.push(check), 145);
  t.after(cancel);
  for (let i = 0; i < 100 && snapshots.at(-1)?.confirmed !== 'CRITICAL'; i++) await wait(40);
  cancel();
  const check = snapshots.at(-1)!;
  assert.equal(check.stalled, false);
  assert.equal(check.confirmed, 'CRITICAL');
  assert.equal(check.summary?.lifecycle.status, 'ACTIVE');
  assert.equal(check.summary?.journey.telegramLinked, false);
  assert.equal(check.result?.evaluation.ageMinutesA, 0);
  assert.equal(check.result?.evaluation.ageMinutesB, 0);
  assert.equal(Date.parse(check.result!.evaluation.evaluatedAt) - Date.parse(initial), 90 * 60000);
  assert.deepEqual(check.transitions?.history.map(h => h.level),
    ['SAFE','WATCH','WATCH','AT_RISK','AT_RISK','CRITICAL']);
  assert.deepEqual(check.history?.dashboardNotifications.map(n => n.level), ['WATCH','AT_RISK','CRITICAL']);
  const html = renderToStaticMarkup(createElement(JourneyControls, { api, journey, check,
    closed: false, busy: false, setBusy() {}, close() {} }));
  assert.match(html, /Mock Telegram link — no Telegram bot active locally/);
  assert.match(html, /Available on dashboard/);
  assert.match(html, /Got it/);
  assert.doesNotMatch(html, /mock_dev_link|Open Telegram|Bearer /);
  const timeline = renderToStaticMarkup(createElement(RiskHistory, { check, mode: 'SIMULATED' }));
  assert.equal(timeline.match(/<li>/g)?.length, 6);
  assert.match(timeline, /Waiting for another fresh update/);
  const current = renderToStaticMarkup(createElement(Assessment, { journey, result: check.result!,
    continuous: true, confirmed: check.confirmed }));
  assert.match(current, /Confirmed alert level: CRITICAL/);
  assert.match(current, /Scheduled:/);
  const key = check.history!.dashboardNotifications.at(-1)!.notificationKey;
  const ack = await api.acknowledge(journey, signal, key);
  assert.equal(ack.ack.ackedNotificationKey, key);
  await wait(90);
  assert.equal((await api.history(journey, signal)).ack?.ackedLevel, 'CRITICAL');
  assert.equal((await api.summary(journey, signal)).lifecycle.status, 'ACTIVE');
  assert.equal(stack.getJourneySimStatus(journey.journeyId)?.paused, true);
  assert.equal(await api.stop(journey, signal), 'STOPPED_BY_USER');
  const final = await readRecords(api, journey, signal);
  assert.equal(final.history?.status, 'STOPPED_BY_USER');
  assert.equal(final.history?.dashboardNotifications.length, 3);
  assert.deepEqual(final.transitions?.history, check.transitions?.history);
});

test('B1 identical trains have isolated clocks and credentials; mock links cannot open', async t => {
  const { api, journey, stack, input } = await stackFor(t);
  await stack.runNextTick();
  await stack.runNextTick();
  const second = await api.create({ ...input, profilePreset: 'custom', requiredTransferMinutes: 39 }, signal);
  await stack.runNextTick();
  const a = await api.summary(journey, signal);
  const b = await api.summary(second, signal);
  assert.equal(a.currentRisk.evaluation.level, 'WATCH');
  assert.equal(b.currentRisk.evaluation.level, 'SAFE');
  assert.equal(b.journey.requiredTransferMinutes, 39);
  assert.equal((await api.history(second, signal)).notifications.length, 0);
  await assert.rejects(api.history({ ...journey, journeyId: second.journeyId }, signal), /access unavailable/);
  for (let i = 0; i < 2; i++) {
    const link = await api.telegram(second, signal);
    assert.ok(link.mock);
    assert.equal(link.expiresInSeconds, 900);
    link.open();
  }
  for (const profilePreset of Object.keys(PROFILE_MINUTES) as (keyof typeof PROFILE_MINUTES)[]) {
    const j = await api.create({ ...input, profilePreset }, signal);
    assert.equal(j.requiredTransferMinutes, PROFILE_MINUTES[profilePreset]);
  }
});

test('out-of-order reads do not attach stale policy state or restore earlier risk', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const early = await api.summary(journey, signal);
  const older = await api.risk(journey, signal);
  await stack.runNextTick();
  const summary = await api.summary(journey, signal);
  const result = await api.risk(journey, signal);
  assert.equal(reconcile({ summary: early, result }).confirmed, undefined);
  assert.equal(reconcile({ summary, result: older }).result, undefined);
  const mismatch = reconcile({ summary, result: older });
  assert.equal(reconcile({ result: older }, mismatch.latestEvaluation).result, undefined);
  assert.equal(reconcile({ result }, mismatch.latestEvaluation).result, result);
  assert.equal(reconcile({ result: older }, Date.parse(result.evaluation.evaluatedAt)).result, undefined);
  assert.equal(reconcile({ summary, result }).confirmed, 'SAFE');
  assert.equal(result.evaluation.level, 'WATCH');
  const history = await api.history(journey, signal);
  assert.equal(reconcile({ summary, history: { ...history, status: 'STOPPED_BY_USER' } }).terminal, 'STOPPED_BY_USER');
});

test('returning to a stopped Monitor never offers active controls', async t => {
  const { api, journey } = await stackFor(t);
  const closed = await api.stop(journey, signal);
  const html = renderToStaticMarkup(createElement(Monitor, {
    api, journey, continuous: true, closed, setClosed() {},
  }));
  assert.match(html, /STOPPED_BY_USER/);
  assert.doesNotMatch(html, /Stop monitoring|Checking both trains|Refresh|Open Telegram/);
});

test('failed stop leaves B1 active; delayed reads after cancellation cannot publish', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const request = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) =>
    url.endsWith('/stop') ? new Response('unavailable', { status: 503 }) : request(url, init));
  await assert.rejects(api.stop(journey, signal), /unavailable/);
  assert.equal((await api.summary(journey, signal)).lifecycle.status, 'ACTIVE');
  const old = await api.risk(journey, signal);
  let published = 0;
  const cancel = monitorJourney({ ...api, async risk() { await wait(25); return old; } },
    journey, true, () => published++, 1);
  cancel();
  await wait(50);
  assert.equal(published, 0);
});

test('continuous defaults use IST; fixed and offline inputs remain separate', () => {
  assert.equal(continuousDemo(new Date('2026-12-20T19:00:00Z')).trainBDate, '2026-12-21');
  assert.equal(demo.trainADate, '2026-12-17');
  assert.equal(simulatedScenarios().length, 7);
});

test('B7.6B reconcile accepts legitimate UNKNOWN projections without permanent syncing or rewriting history', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick(); // SAFE
  const summary = await api.summary(journey, signal);
  const risk = await api.risk(journey, signal);
  const transitions = await api.transitions(journey, signal);
  const acceptedAt = risk.evaluation.evaluatedAt;
  const projectedLater = new Date(Date.parse(acceptedAt) + 16 * 60_000).toISOString();
  const projectedOlder = new Date(Date.parse(acceptedAt) + 10 * 60_000).toISOString();

  // 1. Accepted SAFE/WATCH + STALE_DATA, DEPARTURE_DUE_UNCONFIRMED, EXPIRED_PREDICTION projections align cleanly.
  for (const [reason, stale] of [
    ['STALE_DATA', true],
    ['DEPARTURE_DUE_UNCONFIRMED', false],
    ['EXPIRED_PREDICTION', false],
  ] as const) {
    const projectedResult = {
      ...risk,
      evaluation: {
        ...risk.evaluation,
        level: 'UNKNOWN' as const,
        stale,
        projectedAt: projectedLater,
        ageMinutesA: 16,
        ageMinutesB: 16,
        assessmentAgeMinutesA: 0,
        assessmentAgeMinutesB: 0,
        reasons: [reason],
      },
    };
    const reconciled = reconcile({ summary, result: projectedResult, transitions });
    assert.equal(reconciled.syncing, false, reason);
    assert.equal(reconciled.result, projectedResult, reason);
    assert.equal(transitions.history.at(-1)!.level, 'SAFE', 'must not mutate accepted history');
    // Older projection of same accepted assessment must NOT overwrite newer projection.
    const olderProjResult = {
      ...projectedResult,
      evaluation: { ...projectedResult.evaluation, projectedAt: projectedOlder },
    };
    const staleProj = reconcile({ result: olderProjResult }, reconciled.latestEvaluation, reconciled.latestProjection);
    assert.equal(staleProj.result, undefined, 'older projection must be rejected');
    assert.equal(staleProj.syncing, true, 'older projection must stay syncing');
  }

  // 2. Accepted WATCH + STALE_DATA projection aligns cleanly.
  await stack.runNextTick(); // WATCH
  const watchSummary = await api.summary(journey, signal);
  const watchRisk = await api.risk(journey, signal);
  const watchTransitions = await api.transitions(journey, signal);
  const watchProj = {
    ...watchRisk,
    evaluation: {
      ...watchRisk.evaluation,
      level: 'UNKNOWN' as const,
      stale: true,
      projectedAt: new Date(Date.parse(watchRisk.evaluation.evaluatedAt) + 16 * 60_000).toISOString(),
      reasons: ['STALE_DATA' as const],
    },
  };
  assert.equal(reconcile({ summary: watchSummary, result: watchProj, transitions: watchTransitions }).syncing, false);

  // 3. Unrelated UNKNOWN reason must NOT bypass reconciliation.
  const unrelatedUnknown = {
    ...watchRisk,
    evaluation: {
      ...watchRisk.evaluation,
      level: 'UNKNOWN' as const,
      stale: false,
      projectedAt: new Date(Date.parse(watchRisk.evaluation.evaluatedAt) + 16 * 60_000).toISOString(),
      reasons: ['INVALID_TRANSFER_MINUTES' as const],
    },
  };
  assert.equal(reconcile({ summary: watchSummary, result: unrelatedUnknown, transitions: watchTransitions }).syncing, true);

  // 4. Optional history pagination metadata and evidence-age presentation preserve legacy & B7.6B fields.
  const withEvidenceAge = renderToStaticMarkup(createElement(Assessment, {
    journey,
    result: {
      ...risk,
      evaluation: {
        ...risk.evaluation,
        projectedAt: projectedLater,
        ageMinutesA: 10,
        ageMinutesB: 10,
        assessmentAgeMinutesA: 0,
        assessmentAgeMinutesB: 0,
      },
    },
    continuous: true,
    confirmed: 'SAFE',
    lastCheckedAt: projectedLater,
  }));
  assert.match(withEvidenceAge, /Projected /);
  assert.match(withEvidenceAge, /Last check attempt:/);
  assert.match(withEvidenceAge, /10 min \(at assessment: 0 min\)/);
});

test('B7.6B independent summary and risk projection clocks do not cause permanent syncing', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const summary = await api.summary(journey, signal);
  const risk = await api.risk(journey, signal);
  const evaluatedAt = risk.evaluation.evaluatedAt;
  const projection = (seconds: number) => new Date(Date.parse(evaluatedAt) + seconds * 1000).toISOString();
  const summaryProjection = (projectedAt: string, level = summary.currentRisk.evaluation.level,
    reasons: RiskEvaluation['reasons'] = summary.currentRisk.evaluation.reasons,
    stale = summary.currentRisk.evaluation.stale): PublicJourneyDetailResult => ({
      ...summary,
      currentRisk: { ...summary.currentRisk, evaluation: { ...summary.currentRisk.evaluation, projectedAt, level, reasons, stale } },
    });
  const riskProjection = (projectedAt: string, level = risk.evaluation.level,
    reasons: RiskEvaluation['reasons'] = risk.evaluation.reasons,
    stale = risk.evaluation.stale): JourneyRiskResult => ({
      ...risk,
      evaluation: { ...risk.evaluation, projectedAt, level, reasons, stale },
    });

  // Summary is 2s later than /risk, but both carry identical accepted evidence and risk.
  const first = reconcile({ summary: summaryProjection(projection(2)), result: riskProjection(projection(1)) });
  assert.equal(first.syncing, false);
  assert.ok(first.result);
  assert.equal(first.latestProjection, Date.parse(projection(1)));

  // Repeated polling with no new accepted evidence remains aligned as both clocks advance.
  const repeated = reconcile({ summary: summaryProjection(projection(4)), result: riskProjection(projection(3)) },
    first.latestEvaluation, first.latestProjection);
  assert.equal(repeated.syncing, false);
  assert.ok(repeated.result);

  // Legitimate UNKNOWN projections also reconcile across the independent clocks.
  const unknownReasons: RiskEvaluation['reasons'] = ['STALE_DATA'];
  const unknownSummary = summaryProjection(projection(6), 'UNKNOWN', unknownReasons, true);
  const unknownRisk = riskProjection(projection(5), 'UNKNOWN', unknownReasons, true);
  const unknown = reconcile({ summary: unknownSummary, result: unknownRisk });
  assert.equal(unknown.syncing, false);
  assert.ok(unknown.result);

  // A genuinely newer UNKNOWN accepted assessment still rejects an older positive response.
  const newerEvaluatedAt = new Date(Date.parse(evaluatedAt) + 60_000).toISOString();
  const newerUnknownSummary = {
    ...unknownSummary,
    currentRisk: { ...unknownSummary.currentRisk, evaluation: {
      ...unknownSummary.currentRisk.evaluation, evaluatedAt: newerEvaluatedAt, projectedAt: newerEvaluatedAt,
    } },
  };
  const newerUnknown = reconcile({ summary: newerUnknownSummary, result: risk });
  assert.equal(newerUnknown.result, undefined);
  assert.equal(newerUnknown.syncing, true);

  // A delayed older /risk response is still rejected against the previous /risk projection.
  const accepted = reconcile({ summary: summaryProjection(projection(8)), result: riskProjection(projection(7)) });
  const delayed = reconcile({ summary: summaryProjection(projection(9)), result: riskProjection(projection(6)) },
    accepted.latestEvaluation, accepted.latestProjection);
  assert.equal(delayed.result, undefined);
  assert.equal(delayed.syncing, true);
});

test('B7.6C newer UNKNOWN summary replaces obsolete SAFE reassurance and rejects mismatches', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const summary = await api.summary(journey, signal);
  const risk = await api.risk(journey, signal);
  const transitions = await api.transitions(journey, signal);
  const evaluatedAt = risk.evaluation.evaluatedAt;
  const projection = (seconds: number) => new Date(Date.parse(evaluatedAt) + seconds * 1000).toISOString();
  const safeRisk = {
    ...risk,
    evaluation: { ...risk.evaluation, level: 'SAFE' as const, stale: false, projectedAt: projection(0) },
  };
  const unknownEvaluation = {
    ...safeRisk.evaluation,
    level: 'UNKNOWN' as const,
    stale: false,
    projectedAt: projection(1),
    reasons: ['DEPARTURE_DUE_UNCONFIRMED' as const],
  };
  const unknownSummary = {
    ...summary,
    currentRisk: {
      ...summary.currentRisk,
      evaluation: unknownEvaluation,
      explanation: { ...summary.currentRisk.explanation, en: 'Expected departure time has passed without confirmation.' },
    },
  };

  const replaced = reconcile({ summary: unknownSummary, result: safeRisk, transitions });
  assert.equal(replaced.syncing, false);
  assert.equal(replaced.result?.evaluation.level, 'UNKNOWN');
  const rendered = renderToStaticMarkup(createElement(Assessment, {
    journey, result: replaced.result!, continuous: true,
  }));
  assert.match(rendered, /risk-badge risk-UNKNOWN/);
  assert.doesNotMatch(rendered, /risk-badge risk-SAFE|Connection looks comfortable/);

  // A delayed positive response cannot restore the obsolete SAFE assessment.
  const delayed = reconcile({ summary: unknownSummary, result: safeRisk, transitions },
    replaced.latestEvaluation, replaced.latestProjection);
  assert.equal(delayed.result, undefined);
  assert.equal(delayed.syncing, true);

  // Assessment and evidence identity mismatches fail closed rather than displaying SAFE.
  const mismatchedEvidence = {
    ...safeRisk,
    evaluation: { ...safeRisk.evaluation, sourceUpdatedAtA: projection(-30) },
  };
  const mismatched = reconcile({ summary: unknownSummary, result: mismatchedEvidence, transitions });
  assert.equal(mismatched.result, undefined);
  assert.equal(mismatched.syncing, true);

  const newerEvaluatedAt = new Date(Date.parse(evaluatedAt) + 60_000).toISOString();
  const freshEvaluation = {
    ...safeRisk.evaluation,
    evaluatedAt: newerEvaluatedAt,
    projectedAt: newerEvaluatedAt,
    sourceUpdatedAtA: newerEvaluatedAt,
    sourceUpdatedAtB: newerEvaluatedAt,
  };
  const freshRisk = { ...risk, evaluation: freshEvaluation };
  const freshSummary = {
    ...summary,
    currentRisk: { ...summary.currentRisk, evaluation: freshEvaluation },
  };
  const fresh = reconcile({ summary: freshSummary, result: freshRisk, transitions });
  assert.equal(fresh.syncing, false);
  assert.equal(fresh.result, freshRisk);
});

test('B7.6C stale UNKNOWN reconciles estimated MISSED but not confirmed or malformed MISSED history', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const summary = await api.summary(journey, signal);
  const risk = await api.risk(journey, signal);
  const transitions = await api.transitions(journey, signal);
  const acceptedAt = risk.evaluation.evaluatedAt;
  const projectedAt = new Date(Date.parse(acceptedAt) + 16 * 60_000).toISOString();

  const staleMissedEvaluation = {
    ...risk.evaluation,
    level: 'UNKNOWN' as const,
    missedCertainty: 'ESTIMATED' as const,
    stale: true,
    projectedAt,
    reasons: ['STALE_DATA' as const],
  };
  const staleRisk = { ...risk, evaluation: staleMissedEvaluation };
  const staleSummary = {
    ...summary,
    currentRisk: { ...summary.currentRisk, evaluation: staleMissedEvaluation },
  };
  const estimatedHistory = {
    ...transitions,
    history: transitions.history.map((row, i) => i === transitions.history.length - 1
      ? { ...row, level: 'MISSED' as const, missedCertainty: 'ESTIMATED' as const }
      : row),
  };
  const acceptedHistory = estimatedHistory.history.at(-1)!;
  const estimated = reconcile({ summary: staleSummary, result: staleRisk, transitions: estimatedHistory });
  assert.equal(estimated.syncing, false);
  assert.equal(estimated.result?.evaluation.level, 'UNKNOWN');
  assert.equal(estimatedHistory.history.at(-1), acceptedHistory);
  assert.equal(acceptedHistory.level, 'MISSED');
  assert.equal(acceptedHistory.missedCertainty, 'ESTIMATED');

  const confirmedHistory = {
    ...estimatedHistory,
    history: estimatedHistory.history.map((row, i) => i === estimatedHistory.history.length - 1
      ? { ...row, missedCertainty: 'CONFIRMED' as const }
      : row),
  };
  const confirmed = reconcile({ summary: staleSummary, result: staleRisk, transitions: confirmedHistory });
  assert.equal(confirmed.result, undefined);
  assert.equal(confirmed.syncing, true);

  const malformedHistory = {
    ...estimatedHistory,
    history: estimatedHistory.history.map((row, i) => i === estimatedHistory.history.length - 1
      ? { ...row, missedCertainty: null }
      : row),
  };
  const malformed = reconcile({ summary: staleSummary, result: staleRisk, transitions: malformedHistory });
  assert.equal(malformed.result, undefined);
  assert.equal(malformed.syncing, true);

  const unrelated = {
    ...staleRisk,
    evaluation: { ...staleMissedEvaluation, reasons: ['INVALID_TRANSFER_MINUTES' as const] },
  };
  const unrelatedResult = reconcile({ summary: staleSummary, result: unrelated, transitions: estimatedHistory });
  assert.equal(unrelatedResult.result, undefined);
  assert.equal(unrelatedResult.syncing, true);
});

test('M18H.2 table-driven ordinary matching assessments accept all backend risk levels', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const summary = await api.summary(journey, signal);
  const risk = await api.risk(journey, signal);
  const transitions = await api.transitions(journey, signal);
  const originalHistory = JSON.stringify(transitions.history);
  const evaluatedAt = risk.evaluation.evaluatedAt;
  const projection = (seconds: number) => new Date(Date.parse(evaluatedAt) + seconds * 1000).toISOString();
  const last = transitions.history.at(-1)!;
  const cases: Array<{
    name: string;
    level: RiskEvaluation['level'];
    reasons: RiskEvaluation['reasons'];
    missedCertainty?: RiskEvaluation['missedCertainty'];
    transferState?: RiskEvaluation['transferState'];
  }> = [
    { name: 'SAFE', level: 'SAFE', reasons: ['SAFE_MARGIN'] },
    { name: 'WATCH', level: 'WATCH', reasons: ['WATCH_BUFFER_TIGHT'] },
    { name: 'AT_RISK', level: 'AT_RISK', reasons: ['AT_RISK_MARGIN_TIGHT'] },
    { name: 'CRITICAL', level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'] },
    { name: 'MISSED_ESTIMATED', level: 'MISSED', reasons: ['MISSED_ESTIMATED'], missedCertainty: 'ESTIMATED', transferState: 'CONNECTING_DEPARTED' },
    { name: 'MISSED_CONFIRMED', level: 'MISSED', reasons: ['MISSED_CONFIRMED'], missedCertainty: 'CONFIRMED', transferState: 'CONNECTING_DEPARTED' },
    { name: 'UNKNOWN', level: 'UNKNOWN', reasons: ['TRANSFER_PROGRESS_UNKNOWN'], transferState: 'ARRIVED_PROGRESS_UNKNOWN' },
    { name: 'TRAIN_A_CANCELLED', level: 'UNKNOWN', reasons: ['TRAIN_A_CANCELLED'] },
    { name: 'TRAIN_B_CANCELLED', level: 'UNKNOWN', reasons: ['TRAIN_B_CANCELLED'] },
    { name: 'B_DEPARTED_OUTCOME_UNKNOWN', level: 'UNKNOWN', reasons: ['B_DEPARTED_OUTCOME_UNKNOWN'], transferState: 'CONNECTING_DEPARTED' },
  ];

  for (const [index, item] of cases.entries()) {
    const evaluation = {
      ...risk.evaluation,
      level: item.level,
      reasons: item.reasons,
      stale: false,
      missedCertainty: item.missedCertainty,
      transferState: item.transferState ?? risk.evaluation.transferState,
      projectedAt: projection(2),
    };
    const readEvaluation = { ...evaluation, projectedAt: projection(1) };
    const matchingHistory = {
      ...last,
      evaluatedAt,
      level: item.level,
      missedCertainty: item.missedCertainty ?? null,
      transferState: evaluation.transferState ?? null,
      decisionReason: item.reasons[0]!,
    };
    const matchingTransitions = {
      ...transitions,
      history: [...transitions.history.slice(0, -1), matchingHistory],
    };
    const result = { ...risk, evaluation: readEvaluation };
    const matchingSummary = {
      ...summary,
      currentRisk: { ...summary.currentRisk, evaluation },
    };
    const reconciled = reconcile({ summary: matchingSummary, result, transitions: matchingTransitions });
    assert.equal(reconciled.syncing, false, item.name);
    assert.equal(reconciled.result, result, item.name);
    assert.equal(reconciled.result?.evaluation.level, item.level, item.name);
    assert.equal(reconciled.result?.evaluation.missedCertainty, item.missedCertainty, item.name);
    assert.deepEqual(reconciled.transitions?.history, matchingTransitions.history, item.name);
    assert.equal(reconciled.latestProjection, Date.parse(projection(1)), item.name + ` case ${index}`);
  }
  assert.equal(JSON.stringify(transitions.history), originalHistory);
});

test('M18H.2 table-driven exceptional projections and invalid assessments', async t => {
  const { api, journey, stack } = await stackFor(t);
  await stack.runNextTick();
  const summary = await api.summary(journey, signal);
  const risk = await api.risk(journey, signal);
  const transitions = await api.transitions(journey, signal);
  const acceptedAt = risk.evaluation.evaluatedAt;
  const at = (seconds: number) => new Date(Date.parse(acceptedAt) + seconds * 1000).toISOString();
  const makeHistory = (evaluation: RiskEvaluation) => {
    const last = transitions.history.at(-1)!;
    return {
      ...transitions,
      history: [...transitions.history.slice(0, -1), {
        ...last,
        evaluatedAt: evaluation.evaluatedAt,
        level: evaluation.level,
        missedCertainty: evaluation.missedCertainty ?? null,
        transferState: evaluation.transferState ?? null,
      }],
    };
  };
  const makeUnknown = (reason: RiskEvaluation['reasons'][number], stale = false,
    missedCertainty: RiskEvaluation['missedCertainty'] = undefined) => ({
    ...risk.evaluation,
    level: 'UNKNOWN' as const,
    stale,
    missedCertainty,
    reasons: [reason],
    projectedAt: at(2),
  });
  const makeCheck = (workerEvaluation: RiskEvaluation, readEvaluation: RiskEvaluation,
    history = transitions) => reconcile({
    summary: { ...summary, currentRisk: { ...summary.currentRisk, evaluation: workerEvaluation } },
    result: { ...risk, evaluation: { ...readEvaluation, projectedAt: at(1) } },
    transitions: history,
  });

  const exceptionalCases: Array<{ name: string; check: () => ReturnType<typeof reconcile> }> = [
    {
      name: 'SAFE -> STALE_DATA UNKNOWN',
      check: () => {
        const unknown = makeUnknown('STALE_DATA', true);
        return makeCheck(unknown, { ...unknown, projectedAt: at(1) });
      },
    },
    {
      name: 'SAFE -> DEPARTURE_DUE_UNCONFIRMED UNKNOWN',
      check: () => {
        const unknown = makeUnknown('DEPARTURE_DUE_UNCONFIRMED');
        return makeCheck(unknown, { ...unknown, projectedAt: at(1) });
      },
    },
    {
      name: 'accepted assessment -> EXPIRED_PREDICTION UNKNOWN',
      check: () => {
        const unknown = makeUnknown('EXPIRED_PREDICTION');
        return makeCheck(unknown, { ...unknown, projectedAt: at(1) });
      },
    },
    {
      name: 'older SAFE /risk -> newer UNKNOWN summary',
      check: () => makeCheck(makeUnknown('DEPARTURE_DUE_UNCONFIRMED'), {
        ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: at(1),
      }),
    },
    {
      name: 'MISSED_ESTIMATED -> stale UNKNOWN',
      check: () => {
        const unknown = makeUnknown('STALE_DATA', true, 'ESTIMATED');
        const missedHistory = makeHistory({ ...unknown, level: 'MISSED', stale: false });
        return makeCheck(unknown, { ...unknown, projectedAt: at(1) }, missedHistory);
      },
    },
    {
      name: 'equivalent UNKNOWN projections with independent clocks',
      check: () => {
        const unknown = makeUnknown('STALE_DATA', true);
        const history = makeHistory(unknown);
        return makeCheck(unknown, { ...unknown, projectedAt: at(1) }, history);
      },
    },
    {
      name: 'fresh accepted evidence restores SAFE',
      check: () => {
        const freshAt = new Date(Date.parse(acceptedAt) + 60_000).toISOString();
        const fresh = { ...risk.evaluation, evaluatedAt: freshAt, projectedAt: freshAt,
          sourceUpdatedAtA: freshAt, sourceUpdatedAtB: freshAt, level: 'SAFE' as const,
          stale: false, reasons: ['SAFE_MARGIN' as const] };
        return makeCheck(fresh, fresh);
      },
    },
  ];
  for (const item of exceptionalCases) {
    const reconciled = item.check();
    assert.equal(reconciled.syncing, false, item.name);
    assert.ok(reconciled.result, item.name);
  }

  const confirmedUnknown = makeUnknown('STALE_DATA', true, 'CONFIRMED');
  const confirmedHistory = makeHistory({ ...confirmedUnknown, level: 'MISSED', stale: false });
  const malformedHistory = makeHistory({ ...confirmedUnknown, level: 'MISSED', stale: false,
    missedCertainty: undefined });
  const validUnknown = makeUnknown('STALE_DATA', true);
  const confirmedMissed = {
    ...risk.evaluation,
    level: 'MISSED' as const,
    stale: false,
    missedCertainty: 'CONFIRMED' as const,
    transferState: 'CONNECTING_DEPARTED' as const,
    reasons: ['MISSED_CONFIRMED' as const],
    projectedAt: at(2),
  };
  const estimatedMissed = {
    ...confirmedMissed,
    missedCertainty: 'ESTIMATED' as const,
    reasons: ['MISSED_ESTIMATED' as const],
  };
  const invalidCases: Array<{ name: string; check: () => ReturnType<typeof reconcile> }> = [
    {
      name: 'UNKNOWN cannot override MISSED_CONFIRMED',
      check: () => makeCheck(confirmedUnknown, { ...confirmedUnknown, projectedAt: at(1) }, confirmedHistory),
    },
    {
      name: 'UNKNOWN cannot override malformed MISSED certainty',
      check: () => makeCheck(confirmedUnknown, { ...confirmedUnknown, projectedAt: at(1) }, malformedHistory),
    },
    {
      name: 'unrelated UNKNOWN cannot override SAFE',
      check: () => makeCheck({ ...validUnknown, reasons: ['INVALID_TRANSFER_MINUTES'] }, {
        ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: at(1),
      }),
    },
    {
      name: 'mismatched railway evidence',
      check: () => makeCheck(validUnknown, {
        ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: at(1), sourceUpdatedAtA: at(-30),
      }),
    },
    {
      name: 'mismatched accepted assessment identity',
      check: () => makeCheck(validUnknown, {
        ...risk.evaluation, level: 'SAFE', stale: false, evaluatedAt: at(60), projectedAt: at(61),
      }),
    },
    {
      name: 'delayed older SAFE after newer UNKNOWN',
      check: () => {
        const newer = makeCheck(validUnknown, { ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: at(1) });
        return reconcile({
          summary: { ...summary, currentRisk: { ...summary.currentRisk, evaluation: validUnknown } },
          result: { ...risk, evaluation: { ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: at(0) } },
          transitions,
        }, newer.latestEvaluation, newer.latestProjection);
      },
    },
    {
      name: 'older accepted assessment after newer assessment',
      check: () => {
        const newerAt = at(60);
        const newer = { ...risk.evaluation, evaluatedAt: newerAt, projectedAt: newerAt, level: 'WATCH' as const,
          stale: false, sourceUpdatedAtA: newerAt, sourceUpdatedAtB: newerAt, reasons: ['WATCH_BUFFER_TIGHT' as const] };
        return makeCheck(newer, risk.evaluation);
      },
    },
    {
      name: 'contradictory MISSED certainty',
      check: () => makeCheck({ ...risk.evaluation, level: 'MISSED', stale: false,
        missedCertainty: 'CONFIRMED', transferState: 'CONNECTING_DEPARTED', reasons: ['MISSED_CONFIRMED'] },
      { ...risk.evaluation, level: 'MISSED', stale: false,
        missedCertainty: 'ESTIMATED', transferState: 'CONNECTING_DEPARTED', reasons: ['MISSED_ESTIMATED'], }),
    },
    {
      name: 'MISSED_CONFIRMED projection disagrees with MISSED_ESTIMATED history',
      check: () => makeCheck(confirmedMissed, { ...confirmedMissed, projectedAt: at(1) },
        makeHistory(estimatedMissed)),
    },
    {
      name: 'MISSED_ESTIMATED projection disagrees with MISSED_CONFIRMED history',
      check: () => makeCheck(estimatedMissed, { ...estimatedMissed, projectedAt: at(1) },
        makeHistory(confirmedMissed)),
    },
    {
      name: 'non-UNKNOWN history disagreement without projection clock',
      check: () => makeCheck(
        { ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: undefined,
          reasons: ['SAFE_MARGIN' as const] },
        { ...risk.evaluation, level: 'SAFE', stale: false, projectedAt: at(1),
          reasons: ['SAFE_MARGIN' as const] },
        makeHistory({ ...risk.evaluation, level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'],
          stale: false }),
      ),
    },
    {
      name: 'incompatible UNKNOWN endpoint assessments',
      check: () => makeCheck({ ...validUnknown, reasons: ['TRAIN_A_CANCELLED'] },
        { ...validUnknown, reasons: ['TRAIN_B_CANCELLED'], projectedAt: at(1) }, makeHistory(validUnknown)),
    },
  ];
  for (const item of invalidCases) {
    const reconciled = item.check();
    assert.equal(reconciled.result, undefined, item.name);
    assert.equal(reconciled.syncing, true, item.name);
  }
});

test('B9-01 actual journey service projections reconcile without rewriting accepted history', async () => {
  const repos = createInMemoryRepos();
  const t0 = '2026-12-20T10:00:00+05:30';
  const addMinutes = (iso: string, minutes: number) =>
    new Date(Date.parse(iso) + minutes * 60_000).toISOString();
  const observations: Array<Record<string, unknown>> = [];

  const makeSnapshot = (trainNumber: string, date: string, call: TrainSnapshot['calls'][number]): TrainSnapshot => ({
    trainNumber,
    startDate: date,
    calls: [call],
    sourceUpdatedAt: t0,
    fetchedAt: t0,
    label: 'LIVE',
    source: 'railradar',
  });

  for (const [gap, acceptedLevel, projectedLevel] of [
    [33, 'CRITICAL', 'AT_RISK'],
    [43, 'AT_RISK', 'WATCH'],
    [63, 'WATCH', 'SAFE'],
  ] as const) {
    const etaA = addMinutes(t0, 41);
    const departureB = addMinutes(etaA, gap);
    const trainA = makeSnapshot('993' + gap, '2026-12-20', {
      stationCode: 'PNBE',
      scheduledArrival: etaA,
      arrival: { at: etaA, provenance: 'predicted' },
    });
    const trainB = makeSnapshot('994' + gap, '2026-12-20', {
      stationCode: 'PNBE',
      scheduledDeparture: departureB,
      departure: { at: departureB, provenance: 'predicted' },
    });
    const nowEpoch = Math.floor(Date.parse(t0) / 1000);
    await repos.snapshots.put(trainA, nowEpoch + 7200, nowEpoch);
    await repos.snapshots.put(trainB, nowEpoch + 7200, nowEpoch);
    const created = await createJourney({
      trainANumber: trainA.trainNumber,
      trainADate: trainA.startDate,
      trainBNumber: trainB.trainNumber,
      trainBDate: trainB.startDate,
      interchangeStation: 'PNBE',
      profilePreset: 'luggage',
      dataMode: 'LIVE',
    }, repos, { nowIso: t0 });
    const accepted = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: t0,
      mode: 'live',
    });
    assert.equal(accepted.level, acceptedLevel, `accepted level for gap ${gap}`);
    const journey = (await repos.journeys.getById(created.journeyId))!;
    const leaseUntil = addMinutes(t0, 1);
    const lease = await repos.journeys.claimLease(created.journeyId, `b9-${gap}`, t0, leaseUntil);
    assert.ok(lease);
    const committed = await repos.journeys.commitTickEvaluation({
      journeyId: created.journeyId,
      leaseToken: lease!,
      commitNowIso: t0,
      updates: {
        alertState: journey.alertState,
        lastRisk: accepted,
        lastCheckedAt: t0,
        lastProcessedTickId: `b9-${gap}`,
        lastTickScheduledAt: t0,
        nextCheckAt: addMinutes(t0, 15),
        updatedAt: t0,
      },
      riskEntry: {
        journeyId: created.journeyId,
        evaluatedAt: accepted.evaluatedAt,
        tickId: `b9-${gap}`,
        tickScheduledAt: t0,
        evaluation: accepted,
        decisionReason: 'B9-01_ACCEPTED',
        assessmentDisposition: 'ACCEPTED',
        notified: false,
      },
      riskTtlEpochSeconds: nowEpoch + 7200,
      tickId: `b9-${gap}`,
      tickScheduledAtIso: t0,
      tickTtlEpochSeconds: nowEpoch + 7200,
    });
    assert.equal(committed.committed, true);
    const baselineSummary = await getJourneySummary(created.journeyId, repos, { nowIso: t0 });
    const baselineConfirmedLevel = baselineSummary.lifecycle.confirmedLevel;

    for (const offset of [1, 5, 15]) {
      // Independent endpoint clocks are intentional: summary is read first,
      // then /risk one minute later, with the same accepted evidence.
      const summary = await getJourneySummary(created.journeyId, repos, { nowIso: addMinutes(t0, offset) });
      const risk = await getJourneyRisk(created.journeyId, repos, { nowIso: addMinutes(t0, offset + 1) });
      const history = await getJourneyHistory(created.journeyId, repos, { nowIso: addMinutes(t0, offset + 1) });
      const reconciled = reconcile({
        summary,
        result: risk,
        transitions: history,
      });
      observations.push({
        gap,
        offset,
        acceptedLevel: accepted.level,
        projectedSummaryLevel: summary.currentRisk.evaluation.level,
        projectedRiskLevel: risk.evaluation.level,
        evaluatedAt: risk.evaluation.evaluatedAt,
        summaryProjectedAt: summary.currentRisk.evaluation.projectedAt,
        riskProjectedAt: risk.evaluation.projectedAt,
        sourceUpdatedAtA: risk.evaluation.sourceUpdatedAtA,
        sourceUpdatedAtB: risk.evaluation.sourceUpdatedAtB,
        historyLevel: history.history.at(-1)?.level,
        confirmedLevel: summary.lifecycle.confirmedLevel,
        syncing: reconciled.syncing,
      });
      assert.equal(summary.currentRisk.evaluation.level, projectedLevel, `summary gap ${gap} +${offset}`);
      if (risk.evaluation.level === 'UNKNOWN') {
        assert.ok(risk.evaluation.reasons.includes('STALE_DATA'), `stale risk gap ${gap} +${offset}`);
      } else {
        assert.equal(risk.evaluation.level, projectedLevel, `risk gap ${gap} +${offset}`);
      }
      assert.equal(risk.evaluation.evaluatedAt, accepted.evaluatedAt);
      assert.notEqual(summary.currentRisk.evaluation.projectedAt, risk.evaluation.projectedAt);
      assert.equal(history.history.at(-1)?.level, acceptedLevel);
      assert.equal(reconciled.result?.evaluation.level, risk.evaluation.level);
      assert.equal(reconciled.syncing, false);
      assert.equal(summary.lifecycle.confirmedLevel, baselineConfirmedLevel);
    }
  }
  assert.equal(observations.length, 9);
});

test('M18H.3 exact projection and MISSED certainty acceptance matrix', async () => {
  const t0 = '2026-12-19T11:17:00+05:30';
  const addMinutes = (iso: string, minutes: number) =>
    new Date(Date.parse(iso) + minutes * 60_000).toISOString();
  const projectionCases = [
    { gap: 33, accepted: 'CRITICAL', levels: ['CRITICAL', 'AT_RISK', 'AT_RISK', 'AT_RISK', 'UNKNOWN'] },
    { gap: 43, accepted: 'AT_RISK', levels: ['AT_RISK', 'WATCH', 'WATCH', 'WATCH', 'UNKNOWN'] },
    { gap: 63, accepted: 'WATCH', levels: ['WATCH', 'SAFE', 'SAFE', 'SAFE', 'UNKNOWN'] },
  ] as const;
  const offsets = [0, 1, 5, 15, 16] as const;
  const caseResults: string[] = [];

  const makeSnapshot = (trainNumber: string, call: TrainSnapshot['calls'][number]): TrainSnapshot => ({
    trainNumber,
    startDate: '2026-12-19',
    calls: [call],
    sourceUpdatedAt: t0,
    fetchedAt: t0,
    label: 'LIVE',
    source: 'railradar',
  });

  for (const item of projectionCases) {
    const repos = createInMemoryRepos();
    const etaA = addMinutes(t0, 41);
    const departureB = addMinutes(etaA, item.gap);
    const trainA = makeSnapshot(`1833${item.gap}`, {
      stationCode: 'PNBE',
      scheduledArrival: etaA,
      arrival: { at: etaA, provenance: 'predicted' },
    });
    const trainB = makeSnapshot(`1834${item.gap}`, {
      stationCode: 'PNBE',
      scheduledDeparture: departureB,
      departure: { at: departureB, provenance: 'predicted' },
    });
    const nowEpoch = Math.floor(Date.parse(t0) / 1000);
    await repos.snapshots.put(trainA, nowEpoch + 7200, nowEpoch);
    await repos.snapshots.put(trainB, nowEpoch + 7200, nowEpoch);
    const created = await createJourney({
      trainANumber: trainA.trainNumber,
      trainADate: trainA.startDate,
      trainBNumber: trainB.trainNumber,
      trainBDate: trainB.startDate,
      interchangeStation: 'PNBE',
      profilePreset: 'luggage',
      dataMode: 'LIVE',
    }, repos, { nowIso: t0 });
    const acceptedJourneyId = created.journeyId;
    const accepted = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: t0,
      mode: 'live',
    });
    assert.equal(accepted.level, item.accepted);
    const journey = (await repos.journeys.getById(acceptedJourneyId))!;
    const lease = await repos.journeys.claimLease(acceptedJourneyId, `m183-${item.gap}`, t0, addMinutes(t0, 1));
    assert.ok(lease);
    const committed = await repos.journeys.commitTickEvaluation({
      journeyId: acceptedJourneyId,
      leaseToken: lease!,
      commitNowIso: t0,
      updates: {
        alertState: journey.alertState,
        lastRisk: accepted,
        lastCheckedAt: t0,
        lastProcessedTickId: `m183-${item.gap}`,
        lastTickScheduledAt: t0,
        nextCheckAt: addMinutes(t0, 15),
        updatedAt: t0,
      },
      riskEntry: {
        journeyId: acceptedJourneyId,
        evaluatedAt: accepted.evaluatedAt,
        tickId: `m183-${item.gap}`,
        tickScheduledAt: t0,
        evaluation: accepted,
        decisionReason: 'M18H.3_ACCEPTED',
        assessmentDisposition: 'ACCEPTED',
        notified: false,
      },
      riskTtlEpochSeconds: nowEpoch + 7200,
      tickId: `m183-${item.gap}`,
      tickScheduledAtIso: t0,
      tickTtlEpochSeconds: nowEpoch + 7200,
    });
    assert.equal(committed.committed, true);
    const baseline = (await repos.journeys.getById(acceptedJourneyId))!;
    const baselineAlertState = JSON.stringify(baseline.alertState);
    const baselineSummary = await getJourneySummary(acceptedJourneyId, repos, { nowIso: t0 });
    const baselineHistory = await getJourneyHistory(acceptedJourneyId, repos, { nowIso: t0 });
    const baselineNotifications = (await repos.notifications.listByJourney(acceptedJourneyId)).length;

    for (const [index, offset] of offsets.entries()) {
      const nowIso = addMinutes(t0, offset);
      const summary = await getJourneySummary(acceptedJourneyId, repos, { nowIso });
      const risk = await getJourneyRisk(acceptedJourneyId, repos, { nowIso });
      const history = await getJourneyHistory(acceptedJourneyId, repos, { nowIso });
      const reconciled = reconcile({ summary, result: risk, transitions: history });
      const caseName = `projection gap ${item.gap} T+${offset}`;
      assert.equal(summary.currentRisk.evaluation.level, item.levels[index], caseName);
      assert.equal(risk.evaluation.level, item.levels[index], caseName);
      assert.ok(reconciled.result, caseName);
      assert.equal(reconciled.result?.evaluation.level, item.levels[index], caseName);
      assert.equal(reconciled.syncing, false, caseName);
      assert.equal(summary.currentRisk.evaluation.evaluatedAt, accepted.evaluatedAt, caseName);
      assert.equal(risk.evaluation.evaluatedAt, accepted.evaluatedAt, caseName);
      assert.equal(summary.currentRisk.evaluation.sourceUpdatedAtA, t0, caseName);
      assert.equal(summary.currentRisk.evaluation.sourceUpdatedAtB, t0, caseName);
      assert.equal(risk.evaluation.sourceUpdatedAtA, t0, caseName);
      assert.equal(risk.evaluation.sourceUpdatedAtB, t0, caseName);
      assert.deepEqual(history.history, baselineHistory.history, caseName);
      assert.equal(summary.lifecycle.confirmedLevel, baselineSummary.lifecycle.confirmedLevel, caseName);
      assert.equal((await repos.notifications.listByJourney(acceptedJourneyId)).length, baselineNotifications, caseName);
      assert.equal(JSON.stringify((await repos.journeys.getById(acceptedJourneyId))!.alertState), baselineAlertState, caseName);
      if (offset === 16) {
        assert.equal(risk.evaluation.level, 'UNKNOWN', caseName);
        assert.equal(risk.evaluation.stale, true, caseName);
        assert.ok(risk.evaluation.reasons.includes('STALE_DATA'), caseName);
      }
      caseResults.push(`PASS ${caseName}`);
    }
  }

  const missedCases = [
    { name: 'consistent MISSED_CONFIRMED', certainty: 'CONFIRMED' as const },
    { name: 'consistent MISSED_ESTIMATED', certainty: 'ESTIMATED' as const },
  ];
  const missedChecks: Array<{
    name: string;
    endpoints: 'CONFIRMED' | 'ESTIMATED';
    history: 'CONFIRMED' | 'ESTIMATED';
    expected: boolean;
  }> = [
    ...missedCases.map(item => ({ name: item.name, endpoints: item.certainty, history: item.certainty, expected: true })),
    { name: 'CONFIRMED endpoints versus ESTIMATED history', endpoints: 'CONFIRMED', history: 'ESTIMATED', expected: false },
    { name: 'ESTIMATED endpoints versus CONFIRMED history', endpoints: 'ESTIMATED', history: 'CONFIRMED', expected: false },
  ];

  for (const [index, item] of missedChecks.entries()) {
    const repos = createInMemoryRepos();
    const etaA = addMinutes(t0, -5);
    const departureB = addMinutes(t0, -10);
    const trainA = makeSnapshot(`1835${index}`, {
      stationCode: 'PNBE',
      scheduledArrival: etaA,
      arrival: { at: etaA, provenance: item.endpoints === 'CONFIRMED' ? 'observed' : 'predicted' },
    });
    const trainB = makeSnapshot(`1836${index}`, {
      stationCode: 'PNBE',
      scheduledDeparture: departureB,
      departure: { at: departureB, provenance: 'observed' },
    });
    const nowEpoch = Math.floor(Date.parse(t0) / 1000);
    await repos.snapshots.put(trainA, nowEpoch + 7200, nowEpoch);
    await repos.snapshots.put(trainB, nowEpoch + 7200, nowEpoch);
    const created = await createJourney({
      trainANumber: trainA.trainNumber,
      trainADate: trainA.startDate,
      trainBNumber: trainB.trainNumber,
      trainBDate: trainB.startDate,
      interchangeStation: 'PNBE',
      profilePreset: 'luggage',
      dataMode: 'LIVE',
    }, repos, { nowIso: t0 });
    const accepted = evaluate({
      trainA,
      trainB,
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      now: t0,
      mode: 'live',
    });
    assert.equal(accepted.level, 'MISSED', item.name);
    assert.equal(accepted.missedCertainty, item.endpoints, item.name);
    const journey = (await repos.journeys.getById(created.journeyId))!;
    const lease = await repos.journeys.claimLease(created.journeyId, `m183-missed-${index}`, t0, addMinutes(t0, 1));
    assert.ok(lease);
    const committed = await repos.journeys.commitTickEvaluation({
      journeyId: created.journeyId,
      leaseToken: lease!,
      commitNowIso: t0,
      updates: {
        alertState: journey.alertState,
        lastRisk: accepted,
        lastCheckedAt: t0,
        lastProcessedTickId: `m183-missed-${index}`,
        lastTickScheduledAt: t0,
        nextCheckAt: addMinutes(t0, 15),
        updatedAt: t0,
      },
      riskEntry: {
        journeyId: created.journeyId,
        evaluatedAt: accepted.evaluatedAt,
        tickId: `m183-missed-${index}`,
        tickScheduledAt: t0,
        evaluation: accepted,
        decisionReason: 'M18H.3_MISSED',
        assessmentDisposition: 'ACCEPTED',
        notified: false,
      },
      riskTtlEpochSeconds: nowEpoch + 7200,
      tickId: `m183-missed-${index}`,
      tickScheduledAtIso: t0,
      tickTtlEpochSeconds: nowEpoch + 7200,
    });
    assert.equal(committed.committed, true);
    const summary = await getJourneySummary(created.journeyId, repos, { nowIso: t0 });
    const risk = await getJourneyRisk(created.journeyId, repos, { nowIso: t0 });
    const history = await getJourneyHistory(created.journeyId, repos, { nowIso: t0 });
    assert.equal(summary.currentRisk.evaluation.missedCertainty, item.endpoints, item.name);
    assert.equal(risk.evaluation.missedCertainty, item.endpoints, item.name);
    const alteredHistory = {
      ...history,
      history: history.history.map((row, rowIndex) => rowIndex === history.history.length - 1
        ? { ...row, missedCertainty: item.history }
        : row),
    };
    const checkSummary = item.expected
      ? summary
      : { ...summary, lifecycle: { ...summary.lifecycle, status: 'STOPPED' as const } };
    const reconciled = reconcile({ summary: checkSummary, result: risk, transitions: alteredHistory });
    if (item.expected) {
      assert.ok(reconciled.result, item.name);
      assert.equal(reconciled.result?.evaluation.missedCertainty, item.endpoints, item.name);
      assert.equal(reconciled.syncing, false, item.name);
    } else {
      assert.equal(reconciled.result, undefined, item.name);
      assert.equal(reconciled.syncing, true, item.name);
      assert.equal(reconciled.terminal, 'STOPPED', item.name);
    }
    caseResults.push(`PASS ${item.name}`);
  }

  assert.equal(caseResults.length, 19);
  assert.ok(caseResults.every(value => value.startsWith('PASS ')));
});
