import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { startDevStack } from '../../backend/dev/devStack';
import { PROFILE_MINUTES, type RiskEvaluation } from '../../shared/types';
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
