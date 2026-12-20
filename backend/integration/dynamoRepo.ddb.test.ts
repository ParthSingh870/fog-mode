import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Journey, RiskEvaluation, TrainSnapshot } from '../../shared/types';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { CollectorPreconditionError, runFixtureCollection } from '../services/fixtureCollector';
import { toIstIso } from '../services/normaliser';
import { beginProofCampaign, endProofCampaign, ProofRequestGuard } from '../services/proofCampaign';
import { resolveSnapshotProvider } from '../services/providerFactory';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { monitorTickHandler, resetDefaultMonitorTickDepsForTests } from '../handlers/monitorTick';
import { getJourneyHistory, getJourneyRisk, getJourneySummary } from '../services/journeyService';
import { runMonitorTick } from '../services/monitorService';
import { BudgetProtectedError, SimulatedProvider, SnapshotCoordinator } from '../services/snapshotProviders';

const endpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
const tempTableName = `FogMode_test_${Date.now()}_${randomUUID().slice(0, 6)}`;

const { baseClient, docClient } = createDynamoClients({ endpoint });

function makeJourney(id: string, nextCheckAt = '2026-12-10T16:00:00+05:30'): Journey {
  return {
    journeyId: id,
    tokenHash: `hash_${id}`,
    trainANumber: '12367',
    trainADate: '2026-12-10',
    trainBNumber: '20801',
    trainBDate: '2026-12-10',
    interchangeStation: 'PNBE',
    requiredTransferMinutes: 25,
    profilePreset: 'luggage',
    language: 'en',
    status: 'ACTIVE',
    nextCheckAt,
    alertState: {
      confirmedLevel: 'UNKNOWN',
      pendingCount: 0,
      lastFreshKey: '',
      reminders: 0,
    },
    createdAt: '2026-12-10T15:00:00+05:30',
    updatedAt: '2026-12-10T15:00:00+05:30',
  };
}

const sampleEval: RiskEvaluation = {
  level: 'WATCH',
  availableMinutes: 40.92,
  marginMinutes: 15.92,
  totalBufferMinutes: 0,
  pessimisticMarginMinutes: 15.92,
  reasons: ['WATCH_BUFFER_TIGHT'],
  dataLabel: 'SIMULATED',
  evaluatedAt: '2026-12-10T16:01:00+05:30',
  stale: false,
};

describe(`DynamoRepo integration (isolated table ${tempTableName})`, () => {
  beforeAll(async () => {
    await ensureFogModeTable(baseClient, tempTableName);
  });

  afterAll(async () => {
    await baseClient.send(new DeleteTableCommand({ TableName: tempTableName }));
  });

  it('runs idempotent bootstrap without wiping existing items', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    await repos.journeys.create(makeJourney('jrn_boot'));

    const secondRun = await ensureFogModeTable(baseClient, tempTableName);
    expect(secondRun.created).toBe(false);
    expect(secondRun.gsiVerified).toBe(true);
    expect(secondRun.ttlEnabled).toBe(true);

    const persisted = await repos.journeys.getById('jrn_boot');
    expect(persisted?.journeyId).toBe('jrn_boot');
  });

  it('persists journeys across separate repo instances, queries GSI1 due items, and stops cleanly', async () => {
    const writer = createDynamoRepos(docClient, tempTableName);
    await writer.journeys.create(makeJourney('jrn_due_ist', '2026-12-10T16:00:00+05:30'));
    await writer.journeys.create(makeJourney('jrn_future', '2026-12-10T18:00:00+05:30'));

    // Fresh repository instance (simulates process restart)
    const reader = createDynamoRepos(docClient, tempTableName);
    expect(await reader.journeys.getById('jrn_missing')).toBeNull();

    // Compare against UTC equivalent of 16:05+05:30 -> 10:35Z
    const due = await reader.journeys.listDue('2026-12-10T10:35:00Z');
    const dueIds = due.map((j) => j.journeyId);
    expect(dueIds).toContain('jrn_due_ist');
    expect(dueIds).not.toContain('jrn_future');

    // Ack never closes journey
    const acked = await reader.journeys.acknowledge(
      'jrn_due_ist',
      'WATCH',
      '2026-12-10T16:02:00+05:30'
    );
    expect(acked?.status).toBe('ACTIVE');
    expect(acked?.alertState.ackedLevel).toBe('WATCH');

    // Stop removes journey from DUE index
    const stopped = await reader.journeys.stop('jrn_due_ist', '2026-12-10T16:03:00+05:30');
    expect(stopped?.status).toBe('STOPPED_BY_USER');
    const dueAfterStop = await reader.journeys.listDue('2026-12-10T10:35:00Z');
    expect(dueAfterStop.map((j) => j.journeyId)).not.toContain('jrn_due_ist');
  });

  it('enforces 20 concurrent notification claims: exactly 1 wins, 19 rejected, 0 unexpected errors', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const claims = Array.from({ length: 20 }, () =>
      repos.notifications.claim({
        journeyId: 'jrn_notif_1',
        level: 'CRITICAL',
        episode: 'ep1',
        status: 'CLAIMED',
        channel: 'TELEGRAM',
        messageText: 'Test alert',
        createdAt: '2026-12-10T16:00:00+05:30',
        retryCount: 0,
      })
    );

    const results = await Promise.all(claims);
    expect(results.filter((r) => r === true)).toHaveLength(1);
    expect(results.filter((r) => r === false)).toHaveLength(19);

    // Different journey, different episode, and escalation to MISSED are not suppressed
    expect(
      await repos.notifications.claim({
        journeyId: 'jrn_notif_2',
        level: 'CRITICAL',
        episode: 'ep1',
        status: 'CLAIMED',
        channel: 'TELEGRAM',
        messageText: 'Other journey',
        createdAt: '2026-12-10T16:00:00+05:30',
        retryCount: 0,
      })
    ).toBe(true);
    expect(
      await repos.notifications.claim({
        journeyId: 'jrn_notif_1',
        level: 'CRITICAL',
        episode: 'ep2',
        status: 'CLAIMED',
        channel: 'TELEGRAM',
        messageText: 'New episode',
        createdAt: '2026-12-10T16:30:00+05:30',
        retryCount: 0,
      })
    ).toBe(true);
    expect(
      await repos.notifications.claim({
        journeyId: 'jrn_notif_1',
        level: 'MISSED',
        episode: 'ep1',
        status: 'CLAIMED',
        channel: 'TELEGRAM',
        messageText: 'Escalated',
        createdAt: '2026-12-10T16:40:00+05:30',
        retryCount: 0,
      })
    ).toBe(true);

    await repos.notifications.markSent('jrn_notif_1', 'CRITICAL', 'ep1', '2026-12-10T16:00:02+05:30');
    await repos.notifications.markAcked('jrn_notif_1', 'CRITICAL', 'ep1', '2026-12-10T16:01:00+05:30');
    const history = await repos.notifications.listByJourney('jrn_notif_1');
    const ep1Crit = history.find((n) => n.level === 'CRITICAL' && n.episode === 'ep1');
    expect(ep1Crit?.status).toBe('ACKED');
  });

  it('prevents concurrent lease claims (even same worker) and rejects expired/stale lease updates', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    await repos.journeys.create(makeJourney('jrn_lease', '2026-12-10T16:00:00+05:30'));

    // 10 concurrent claims including duplicate same-worker calls
    const attempts = await Promise.all([
      repos.journeys.claimLease(
        'jrn_lease',
        'worker-same',
        '2026-12-10T16:00:05+05:30',
        '2026-12-10T16:01:05+05:30'
      ),
      repos.journeys.claimLease(
        'jrn_lease',
        'worker-same',
        '2026-12-10T16:00:05+05:30',
        '2026-12-10T16:01:05+05:30'
      ),
      ...Array.from({ length: 8 }, (_, idx) =>
        repos.journeys.claimLease(
          'jrn_lease',
          `worker-${idx}`,
          '2026-12-10T16:00:05+05:30',
          '2026-12-10T16:01:05+05:30'
        )
      ),
    ]);

    const winners = attempts.filter((t): t is string => typeof t === 'string');
    expect(winners).toHaveLength(1);
    const token1 = winners[0]!;

    // Expired lease update rejected even before any other worker re-claims
    const expiredUpdate = await repos.journeys.updateAfterEvaluation('jrn_lease', {
      leaseToken: token1,
      nowIso: '2026-12-10T16:01:10+05:30',
      alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k1', reminders: 0 },
      lastRisk: sampleEval,
      nextCheckAt: '2026-12-10T16:15:00+05:30',
      updatedAt: '2026-12-10T16:01:10+05:30',
    });
    expect(expiredUpdate).toBe(false);

    // Recovery after expiry by new worker yields a different lease token
    const token2 = await repos.journeys.claimLease(
      'jrn_lease',
      'worker-recovery',
      '2026-12-10T16:01:10+05:30',
      '2026-12-10T16:02:10+05:30'
    );
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    // Old worker's stale token cannot overwrite new worker's lease
    const staleUpdate = await repos.journeys.updateAfterEvaluation('jrn_lease', {
      leaseToken: token1,
      nowIso: '2026-12-10T16:01:20+05:30',
      alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: 'k1', reminders: 0 },
      lastRisk: sampleEval,
      nextCheckAt: '2026-12-10T16:10:00+05:30',
      updatedAt: '2026-12-10T16:01:20+05:30',
    });
    expect(staleUpdate).toBe(false);

    // New worker succeeds
    const validUpdate = await repos.journeys.updateAfterEvaluation('jrn_lease', {
      leaseToken: token2!,
      nowIso: '2026-12-10T16:01:25+05:30',
      alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k2', reminders: 0 },
      lastRisk: sampleEval,
      nextCheckAt: '2026-12-10T16:15:00+05:30',
      updatedAt: '2026-12-10T16:01:25+05:30',
    });
    expect(validUpdate).toBe(true);
  });

  it('protects API budget under concurrency, at reserve boundary, and with zero available budget', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);

    // Zero available budget (limit == reserveFloor)
    const zeroRes = await repos.budget.tryConsume('2026-11-14', 50, 50);
    expect(zeroRes.allowed).toBe(false);
    expect(zeroRes.state.used).toBe(0);
    expect(zeroRes.state.effectiveLimit).toBe(0);

    // 20 concurrent increments with limit=10, reserveFloor=3 -> effectiveLimit=7
    const calls = Array.from({ length: 20 }, () => repos.budget.tryConsume('2026-12-14', 10, 3));
    const outcomes = await Promise.all(calls);
    const allowedCount = outcomes.filter((o) => o.allowed).length;
    const rejectedCount = outcomes.filter((o) => !o.allowed).length;

    expect(allowedCount).toBe(7);
    expect(rejectedCount).toBe(13);

    const finalState = await repos.budget.get('2026-12-14', 10, 3);
    expect(finalState.used).toBe(7);
    expect(finalState.remaining).toBe(0);
  });

  it('enforces snapshot label isolation, monotonic sourceUpdatedAt, TTL expiry, and chronological risk history', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const nowEpoch = 1_800_000_000;

    const liveSnap: TrainSnapshot = {
      trainNumber: '12367',
      startDate: '2026-12-10',
      calls: [],
      sourceUpdatedAt: '2026-12-10T17:10:00+05:30',
      fetchedAt: '2026-12-10T17:12:00+05:30',
      label: 'LIVE',
      source: 'railradar',
    };

    expect(await repos.snapshots.put(liveSnap, nowEpoch + 600, nowEpoch)).toBe(true);
    // Identical sourceUpdatedAt rejected
    expect(await repos.snapshots.put(liveSnap, nowEpoch + 600, nowEpoch)).toBe(false);
    // Older sourceUpdatedAt rejected
    expect(
      await repos.snapshots.put(
        { ...liveSnap, sourceUpdatedAt: '2026-12-10T17:05:00+05:30' },
        nowEpoch + 600,
        nowEpoch
      )
    ).toBe(false);

    // SIMULATED and RECORDED stored separately without contaminating LIVE
    expect(
      await repos.snapshots.put(
        { ...liveSnap, label: 'SIMULATED', source: 'simulated' },
        nowEpoch + 600,
        nowEpoch
      )
    ).toBe(true);
    const gotLive = await repos.snapshots.get('12367', '2026-12-10', 'LIVE', nowEpoch + 100);
    expect(gotLive?.label).toBe('LIVE');
    expect(gotLive?.sourceUpdatedAt).toBe('2026-12-10T17:10:00+05:30');

    // App-level TTL expiry
    expect(await repos.snapshots.get('12367', '2026-12-10', 'LIVE', nowEpoch + 700)).toBeNull();

    // Risk history chronological order & TTL filtering
    await repos.risks.append(
      {
        journeyId: 'jrn_hist',
        evaluatedAt: '2026-12-10T17:05:00+05:30',
        evaluation: sampleEval,
        decisionReason: 'SECOND_IN_TIME',
        notified: false,
      },
      nowEpoch + 600
    );
    await repos.risks.append(
      {
        journeyId: 'jrn_hist',
        evaluatedAt: '2026-12-10T17:00:00+05:30',
        evaluation: { ...sampleEval, level: 'SAFE' },
        decisionReason: 'FIRST_IN_TIME',
        notified: false,
      },
      nowEpoch + 600
    );

    const activeHistory = await repos.risks.listByJourney('jrn_hist', 10, nowEpoch + 100);
    expect(activeHistory.map((h) => h.decisionReason)).toEqual([
      'FIRST_IN_TIME',
      'SECOND_IN_TIME',
    ]);
    const expiredHistory = await repos.risks.listByJourney('jrn_hist', 10, nowEpoch + 700);
    expect(expiredHistory).toEqual([]);
  });

  it('supports GSI1 pagination, tick deduplication, watchdog persistence, and provider budget sync', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);

    // Pagination across 5 due journeys with page size 2
    for (let i = 1; i <= 5; i++) {
      await repos.journeys.create(
        makeJourney(`jrn_page_${i}`, `2026-12-10T16:0${i}:00+05:30`)
      );
    }
    const collectedIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await repos.journeys.listDuePage('2026-12-10T16:10:00+05:30', 2, cursor);
      collectedIds.push(...page.items.map((j) => j.journeyId));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor);
    expect(pages).toBeGreaterThanOrEqual(3);
    expect(collectedIds.filter((id) => id.startsWith('jrn_page_'))).toHaveLength(5);

    // Tick dedupe survives fresh repo instance
    const tickId = 'tick_2026-12-10T10:30';
    expect(
      await repos.ticks.markTickProcessed(
        'jrn_page_1',
        tickId,
        '2026-12-10T10:30:00Z',
        Math.floor(Date.now() / 1000) + 3600
      )
    ).toBe(true);
    expect(
      await repos.ticks.markTickProcessed(
        'jrn_page_1',
        tickId,
        '2026-12-10T10:30:00Z',
        Math.floor(Date.now() / 1000) + 3600
      )
    ).toBe(false);
    const freshRepos = createDynamoRepos(docClient, tempTableName);
    expect(await freshRepos.ticks.hasProcessedTick('jrn_page_1', tickId)).toBe(true);

    // Watchdog persistence
    await repos.watchdog.recordTickReceived('2026-12-17T17:00:00+05:30');
    await repos.watchdog.recordTickSuccess('2026-12-17T17:00:02+05:30', 0);
    const wd = await freshRepos.watchdog.getState();
    expect(wd.lastTickReceivedAt).toBe('2026-12-17T17:00:00+05:30');
    expect(wd.lastSuccessfulProcessAt).toBe('2026-12-17T17:00:02+05:30');

    // Budget sync with reserveFloor >= 150 & monotonic protection
    const sync1 = await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14-sync',
      used: 15,
      limit: 500,
      syncedAtIso: '2026-12-17T17:00:00+05:30',
    });
    expect(sync1.updated).toBe(true);
    expect(sync1.state.reserveFloor).toBe(150);
    expect(sync1.state.usableRemaining).toBe(335);

    const sync2 = await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14-sync',
      used: 5,
      limit: 500,
      syncedAtIso: '2026-12-17T17:01:00+05:30',
    });
    expect(sync2.state.internalUsed).toBe(15);
  });

  it('enforces atomic transactional commitTickEvaluation with lease fencing & pre-existing notification handling in DynamoDB', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const jId = `jrn_tx_${randomUUID().slice(0, 6)}`;
    await repos.journeys.create({
      ...makeJourney(jId, '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
    });

    const token1 = await repos.journeys.claimLease(
      jId,
      'worker-a',
      '2026-12-17T16:05:00+05:30',
      '2026-12-17T16:05:45+05:30'
    );
    expect(token1).toBeTruthy();

    // 1. Expired lease commit at 16:06:00 must be rejected by TransactWriteCommand ConditionExpression with zero writes!
    const expiredCommit = await repos.journeys.commitTickEvaluation({
      journeyId: jId,
      leaseToken: token1!,
      commitNowIso: '2026-12-17T16:06:00+05:30',
      updates: {
        alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k1', reminders: 0 },
        lastRisk: { ...sampleEval, evaluatedAt: '2026-12-17T16:06:00+05:30' },
        lastCheckedAt: '2026-12-17T16:06:00+05:30',
        lastProcessedTickId: 'tick_exp',
        lastTickScheduledAt: '2026-12-17T10:35:00.000Z',
        nextCheckAt: '2026-12-17T16:36:00+05:30',
        updatedAt: '2026-12-17T16:06:00+05:30',
      },
      riskEntry: {
        journeyId: jId,
        evaluatedAt: '2026-12-17T16:06:00+05:30',
        tickId: 'tick_exp',
        tickScheduledAt: '2026-12-17T10:35:00.000Z',
        evaluation: sampleEval,
        decisionReason: 'EXPIRED_WORKER',
        notified: true,
      },
      riskTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:06:00+05:30') / 1000) + 3600,
      tickId: 'tick_exp',
      tickScheduledAtIso: '2026-12-17T10:35:00.000Z',
      tickTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:06:00+05:30') / 1000) + 3600,
      notificationIntent: {
        journeyId: jId,
        level: 'WATCH',
        episode: '2026-12-17_WATCH',
        status: 'CLAIMED',
        channel: 'DASHBOARD',
        messageText: 'expired worker alert',
        createdAt: '2026-12-17T16:06:00+05:30',
        retryCount: 0,
      },
    });
    const testReadEpoch = Math.floor(Date.parse('2026-12-17T16:08:00+05:30') / 1000);
    expect(expiredCommit.committed).toBe(false);
    expect(expiredCommit.reason).toBe('LEASE_LOST_OR_EXPIRED');
    expect(await repos.risks.listByJourney(jId, 10, testReadEpoch)).toEqual([]);
    expect(await repos.notifications.listByJourney(jId)).toEqual([]);

    // 2. Worker B claims expired lease & commits with new notification intent cleanly
    const token2 = await repos.journeys.claimLease(
      jId,
      'worker-b',
      '2026-12-17T16:06:05+05:30',
      '2026-12-17T16:06:50+05:30'
    );
    expect(token2).toBeTruthy();
    const okCommit = await repos.journeys.commitTickEvaluation({
      journeyId: jId,
      leaseToken: token2!,
      commitNowIso: '2026-12-17T16:06:10+05:30',
      updates: {
        alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k2', reminders: 0 },
        lastRisk: { ...sampleEval, evaluatedAt: '2026-12-17T16:06:10+05:30' },
        lastCheckedAt: '2026-12-17T16:06:10+05:30',
        lastProcessedTickId: 'tick_b1',
        lastTickScheduledAt: '2026-12-17T10:36:00.000Z',
        nextCheckAt: '2026-12-17T16:06:00+05:30', // due for step 3
        updatedAt: '2026-12-17T16:06:10+05:30',
      },
      riskEntry: {
        journeyId: jId,
        evaluatedAt: '2026-12-17T16:06:10+05:30',
        tickId: 'tick_b1',
        tickScheduledAt: '2026-12-17T10:36:00.000Z',
        evaluation: sampleEval,
        decisionReason: 'LEVEL_TRANSITION_UNKNOWN_TO_WATCH',
        notified: true,
      },
      riskTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:06:10+05:30') / 1000) + 3600,
      tickId: 'tick_b1',
      tickScheduledAtIso: '2026-12-17T10:36:00.000Z',
      tickTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:06:10+05:30') / 1000) + 3600,
      notificationIntent: {
        journeyId: jId,
        level: 'WATCH',
        episode: '2026-12-17_WATCH',
        status: 'CLAIMED',
        channel: 'DASHBOARD',
        messageText: 'fresh watch alert',
        createdAt: '2026-12-17T16:06:10+05:30',
        retryCount: 0,
      },
    });
    expect(okCommit.committed).toBe(true);
    expect(okCommit.notificationClaimed).toBe(true);
    expect(await repos.notifications.listByJourney(jId)).toHaveLength(1);

    // 3. Subsequent tick with ALREADY-EXISTING notification claim still commits core journey/history/tick!
    const token3 = await repos.journeys.claimLease(
      jId,
      'worker-c',
      '2026-12-17T16:07:00+05:30',
      '2026-12-17T16:07:45+05:30'
    );
    expect(token3).toBeTruthy();
    const retryExistingNotif = await repos.journeys.commitTickEvaluation({
      journeyId: jId,
      leaseToken: token3!,
      commitNowIso: '2026-12-17T16:07:05+05:30',
      updates: {
        alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: 'k3', reminders: 0 },
        lastRisk: { ...sampleEval, evaluatedAt: '2026-12-17T16:07:05+05:30' },
        lastCheckedAt: '2026-12-17T16:07:05+05:30',
        lastProcessedTickId: 'tick_c2',
        lastTickScheduledAt: '2026-12-17T10:37:00.000Z',
        nextCheckAt: '2026-12-17T16:37:05+05:30',
        updatedAt: '2026-12-17T16:07:05+05:30',
      },
      riskEntry: {
        journeyId: jId,
        evaluatedAt: '2026-12-17T16:07:05+05:30',
        tickId: 'tick_c2',
        tickScheduledAt: '2026-12-17T10:37:00.000Z',
        evaluation: sampleEval,
        decisionReason: 'RECHECK_WITH_EXISTING_INTENT',
        notified: false,
      },
      riskTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:07:05+05:30') / 1000) + 3600,
      tickId: 'tick_c2',
      tickScheduledAtIso: '2026-12-17T10:37:00.000Z',
      tickTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:07:05+05:30') / 1000) + 3600,
      notificationIntent: {
        journeyId: jId,
        level: 'WATCH',
        episode: '2026-12-17_WATCH',
        status: 'CLAIMED',
        channel: 'DASHBOARD',
        messageText: 'duplicate watch episode',
        createdAt: '2026-12-17T16:07:05+05:30',
        retryCount: 0,
      },
    });
    expect(retryExistingNotif.committed).toBe(true);
    expect(retryExistingNotif.notificationClaimed).toBe(false);
    expect(retryExistingNotif.notificationAlreadyExists).toBe(true);
    expect(await repos.notifications.listByJourney(jId)).toHaveLength(1);
    expect(await repos.risks.listByJourney(jId, 10, testReadEpoch)).toHaveLength(2);
  });

  it('prevents expired TTL snapshots from being overwritten by older timestamps and coordinates across instances', async () => {
    const reposA = createDynamoRepos(docClient, tempTableName);
    const reposB = createDynamoRepos(docClient, tempTableName);
    const t0Epoch = 1_850_000_000;
    const baseIso = '2026-12-17T17:10:00+05:30';

    const newerSnap: TrainSnapshot = {
      trainNumber: '99123',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: baseIso, provenance: 'observed' } }],
      sourceUpdatedAt: baseIso,
      fetchedAt: baseIso,
      label: 'SIMULATED',
      source: 'simulated',
    };
    const olderSnap: TrainSnapshot = {
      ...newerSnap,
      sourceUpdatedAt: '2026-12-17T17:00:00+05:30',
      fetchedAt: '2026-12-17T17:20:00+05:30',
    };

    expect(await reposA.snapshots.put(newerSnap, t0Epoch + 100, t0Epoch)).toBe(true);

    // Physical item is TTL-expired at t0Epoch + 200, yet older sourceUpdatedAt MUST still be rejected!
    expect(await reposB.snapshots.put(olderSnap, t0Epoch + 500, t0Epoch + 200)).toBe(false);
    expect(
      await reposB.snapshots.get('99123', '2026-12-17', 'SIMULATED', t0Epoch + 200)
    ).toBeNull();

    // Equal sourceUpdatedAt refreshes expired TTL cleanly without overwriting source freshness
    expect(
      await reposB.snapshots.put(
        { ...newerSnap, fetchedAt: '2026-12-17T17:21:00+05:30' },
        t0Epoch + 500,
        t0Epoch + 200
      )
    ).toBe(true);

    const sim = new SimulatedProvider();
    sim.register('99123', '2026-12-17', olderSnap);
    const coordB = new SnapshotCoordinator(reposB.snapshots, sim);
    const fetched = await coordB.getOrFetch({
      trainNumber: '99123',
      startDate: '2026-12-17',
      nowIso: new Date((t0Epoch + 210) * 1000).toISOString(),
      bypassCache: true,
    });
    expect(fetched.origin).toBe('cache');
    expect(fetched.snapshot?.sourceUpdatedAt).toBe(baseIso);
  });

  it('enforces atomic synced budget & reserve floor in DynamoDB and invokes monitorTickHandler with AWS Lambda Context', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);

    // Unsynced cycle rejects live-style consumption atomically in DynamoDB
    const unsynced = await repos.budget.tryConsume('2026-12-14-live-atomic', 500, 150, {
      requireSynced: true,
    });
    expect(unsynced.allowed).toBe(false);

    // Sync with cap near boundary: limit 500, reserve 150 -> effective 350, used 347 -> 3 slots left
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14-live-atomic',
      used: 347,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-17T18:00:00+05:30',
    });

    const concurrent = await Promise.all(
      Array.from({ length: 10 }, () =>
        repos.budget.tryConsume('2026-12-14-live-atomic', 500, 150, { requireSynced: true })
      )
    );
    expect(concurrent.filter((r) => r.allowed)).toHaveLength(3);
    expect(concurrent.filter((r) => !r.allowed)).toHaveLength(7);

    // Now test Lambda monitorTickHandler(event, awsContext) against isolated DynamoDB temp table
    const prevEnv = { ...process.env };
    try {
      process.env.FOGMODE_PROFILE = 'aws-local';
      process.env.FOGMODE_STORAGE = 'dynamodb';
      process.env.FOGMODE_PROVIDER = 'simulated';
      process.env.DYNAMODB_ENDPOINT = endpoint;
      process.env.DYNAMODB_TABLE_NAME = tempTableName;
      resetDefaultMonitorTickDepsForTests();

      const lambdaRes = await monitorTickHandler(
        {
          Records: [
            {
              messageId: 'ddb-lambda-msg-1',
              receiptHandle: 'rh-1',
              body: JSON.stringify({
                type: 'MONITOR_TICK',
                scheduledAt: '2026-12-17T18:05:00+05:30',
              }),
            },
          ],
        },
        {
          awsRequestId: 'ddb-lambda-ctx-1',
          functionName: 'FogModeMonitorTickFunction',
        }
      );
      expect(lambdaRes.batchItemFailures).toEqual([]);
      expect(lambdaRes.processedIds).toEqual(['ddb-lambda-msg-1']);
    } finally {
      resetDefaultMonitorTickDepsForTests();
      process.env = { ...prevEnv };
    }
  });

  it('verifies DynamoDB parity on equal-TTL payload preservation, LIVE future-cache recovery, stopped-journey rejection & truthful notification history', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const baseIso = '2026-12-17T18:00:00+05:30';
    const baseEpoch = Math.floor(Date.parse(baseIso) / 1000);

    // 1. Future LIVE sourceUpdatedAt > 2m clock skew is rejected on empty cache
    const futureBad: TrainSnapshot = {
      trainNumber: '99777',
      startDate: '2026-12-17',
      calls: [],
      sourceUpdatedAt: '2026-12-17T23:00:00+05:30',
      fetchedAt: baseIso,
      label: 'LIVE',
      source: 'railradar',
    };
    expect(await repos.snapshots.put(futureBad, baseEpoch + 300, baseEpoch)).toBe(false);
    expect(await repos.snapshots.get('99777', '2026-12-17', 'LIVE', baseEpoch)).toBeNull();

    // 2. Inject pre-existing poisoned future LIVE record using skewed epoch, then recover via legitimate concurrent puts
    const poisonedEpoch = Math.floor(Date.parse('2026-12-17T23:00:00+05:30') / 1000);
    expect(await repos.snapshots.put(futureBad, poisonedEpoch + 3600, poisonedEpoch)).toBe(true);

    const recovery1805: TrainSnapshot = {
      ...futureBad,
      trainName: 'Recovered1805',
      sourceUpdatedAt: '2026-12-17T18:05:00+05:30',
      fetchedAt: '2026-12-17T18:05:05+05:30',
    };
    const coord = new SnapshotCoordinator(repos.snapshots, {
      label: 'LIVE',
      name: 'ddb-recovery',
      async getSnapshot() {
        return recovery1805;
      },
    });
    const recRes = await coord.getOrFetch({
      trainNumber: '99777',
      startDate: '2026-12-17',
      nowIso: '2026-12-17T18:05:05+05:30',
    });
    expect(recRes.origin).toBe('provider');
    expect(recRes.snapshot?.trainName).toBe('Recovered1805');

    // 3. Equal expired TTL refresh preserves original stored payload & fetchedAt (matches InMemorySnapshotRepo)
    const expEpoch = Math.floor(Date.parse('2026-12-17T18:12:00+05:30') / 1000);
    const alteredEqual: TrainSnapshot = {
      ...recovery1805,
      trainName: 'AlteredEqualShouldNotOverwrite',
      fetchedAt: '2026-12-17T18:12:00+05:30',
    };
    expect(await repos.snapshots.put(alteredEqual, expEpoch + 300, expEpoch)).toBe(true);
    const storedAfterEqual = await repos.snapshots.get('99777', '2026-12-17', 'LIVE', expEpoch + 10);
    expect(storedAfterEqual?.trainName).toBe('Recovered1805');
    expect(storedAfterEqual?.fetchedAt).toBe('2026-12-17T18:05:05+05:30');

    // 4. Stopped journey rejects commitTickEvaluation, and historical entries record notified=false & ALREADY_EXISTS
    const jStopped = `jrn_stop_${randomUUID().slice(0, 6)}`;
    await repos.journeys.create({
      ...makeJourney(jStopped, '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
    });
    const tok = await repos.journeys.claimLease(
      jStopped,
      'worker-stop-test',
      '2026-12-17T16:05:00+05:30',
      '2026-12-17T16:06:00+05:30'
    );
    await repos.journeys.stop(jStopped, '2026-12-17T16:05:05+05:30');
    const stoppedCommit = await repos.journeys.commitTickEvaluation({
      journeyId: jStopped,
      leaseToken: tok!,
      commitNowIso: '2026-12-17T16:05:10+05:30',
      updates: {
        alertState: { confirmedLevel: 'WATCH', pendingCount: 0, lastFreshKey: '', reminders: 0 },
        lastRisk: sampleEval,
        lastCheckedAt: '2026-12-17T16:05:10+05:30',
        lastProcessedTickId: 'tick_stop',
        lastTickScheduledAt: '2026-12-17T10:35:00.000Z',
        nextCheckAt: '2026-12-17T16:35:10+05:30',
        updatedAt: '2026-12-17T16:05:10+05:30',
      },
      riskEntry: {
        journeyId: jStopped,
        evaluatedAt: '2026-12-17T16:05:10+05:30',
        evaluation: sampleEval,
        decisionReason: 'STOPPED_RACE',
        notified: false,
      },
      riskTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:05:10+05:30') / 1000) + 3600,
      tickId: 'tick_stop',
      tickScheduledAtIso: '2026-12-17T10:35:00.000Z',
      tickTtlEpochSeconds: Math.floor(Date.parse('2026-12-17T16:05:10+05:30') / 1000) + 3600,
    });
    expect(stoppedCommit.committed).toBe(false);
    expect(stoppedCommit.reason).toBe('LEASE_LOST_OR_EXPIRED');
  });

  it('DynamoAlternativesCacheRepo: puts/gets normalized route entries, hides expired logical TTL before physical TTL, and enforces monotonic fetchedAt', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const cacheRepo = repos.alternativesCache!;
    const cacheKey = `LIVE#PNBE#NDLS#2026-12-18#livetrue#${randomUUID().slice(0, 6)}`;
    const baseEpoch = Math.floor(Date.parse('2026-12-18T12:00:00Z') / 1000);

    // 1. Cache put & get hit
    const saved = await cacheRepo.put(
      {
        cacheKey,
        dataLabel: 'LIVE',
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        variant: 'livetrue',
        candidates: [
          {
            trainNumber: '12309',
            trainName: 'Rajdhani Exp',
            departureAt: '2026-12-18T19:15:00+05:30',
            departureProvenance: 'predicted',
            fromStation: 'PNBE',
            toStation: 'NDLS',
            boardingDate: '2026-12-18',
            dataLabel: 'LIVE',
          },
        ],
        fetchedAt: '2026-12-18T17:30:00+05:30',
        expiresAtEpochSeconds: baseEpoch + 600,
        ttlEpochSeconds: baseEpoch + 1200,
      },
      baseEpoch
    );
    expect(saved).toBe(true);
    const hit = await cacheRepo.get(cacheKey, baseEpoch + 60);
    expect(hit?.candidates).toHaveLength(1);
    expect(hit?.candidates[0]!.trainNumber).toBe('12309');

    // 2. Monotonic fetchedAt: older and equal timestamps cannot overwrite unexpired entry
    expect(
      await cacheRepo.put(
        {
          cacheKey,
          dataLabel: 'LIVE',
          fromStation: 'PNBE',
          toStation: 'NDLS',
          boardingDate: '2026-12-18',
          variant: 'livetrue',
          candidates: [],
          fetchedAt: '2026-12-18T17:20:00+05:30',
          expiresAtEpochSeconds: baseEpoch + 900,
          ttlEpochSeconds: baseEpoch + 1200,
        },
        baseEpoch + 65
      )
    ).toBe(false);
    expect(
      await cacheRepo.put(
        {
          cacheKey,
          dataLabel: 'LIVE',
          fromStation: 'PNBE',
          toStation: 'NDLS',
          boardingDate: '2026-12-18',
          variant: 'livetrue',
          candidates: [],
          fetchedAt: '2026-12-18T17:30:00+05:30',
          expiresAtEpochSeconds: baseEpoch + 900,
          ttlEpochSeconds: baseEpoch + 1200,
        },
        baseEpoch + 70
      )
    ).toBe(false);
    expect((await cacheRepo.get(cacheKey, baseEpoch + 75))?.candidates).toHaveLength(1);

    // 3. Logical TTL expiration hides entry before physical DynamoDB TTL, and allows refresh write
    expect(await cacheRepo.get(cacheKey, baseEpoch + 605)).toBeNull();
    const refreshed = await cacheRepo.put(
      {
        cacheKey,
        dataLabel: 'LIVE',
        fromStation: 'PNBE',
        toStation: 'NDLS',
        boardingDate: '2026-12-18',
        variant: 'livetrue',
        candidates: [
          {
            trainNumber: '12393',
            trainName: 'Sampoorna Kranti',
            departureAt: '2026-12-18T19:25:00+05:30',
            departureProvenance: 'predicted',
            fromStation: 'PNBE',
            toStation: 'NDLS',
            boardingDate: '2026-12-18',
            dataLabel: 'LIVE',
          },
        ],
        fetchedAt: '2026-12-18T17:40:05+05:30',
        expiresAtEpochSeconds: baseEpoch + 1205,
        ttlEpochSeconds: baseEpoch + 1805,
      },
      baseEpoch + 605
    );
    expect(refreshed).toBe(true);
    expect((await cacheRepo.get(cacheKey, baseEpoch + 610))?.candidates[0]!.trainNumber).toBe(
      '12393'
    );
  });

  it('DynamoAlternativesCacheRepo: enforces 60s refresh cooldown, recovers abandoned 30s claims, and protects concurrent refresh claims', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const cacheRepo = repos.alternativesCache!;
    const claimBaseEpoch = Math.floor(Date.parse('2026-12-18T12:00:00Z') / 1000);

    // 1. Concurrent refresh claim protection: 10 parallel callers -> strictly 1 winner, 9 IN_FLIGHT_CONFLICT
    const concurrentKey = `jrn_conc_${randomUUID().slice(0, 6)}#PNBE#NDLS#2026-12-18`;
    const concurrentResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        cacheRepo.tryClaimRefresh({
          claimKey: concurrentKey,
          claimToken: `conc_tok_${idx}`,
          nowUtcIso: '2026-12-18T12:00:00.000Z',
          claimExpiresAtUtc: '2026-12-18T12:00:30.000Z',
          minCooldownSeconds: 60,
        })
      )
    );
    const winners = concurrentResults.filter((r) => r.acquired);
    const conflicts = concurrentResults.filter((r) => !r.acquired);
    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(9);
    for (const c of conflicts) {
      expect(c.reason).toBe('IN_FLIGHT_CONFLICT');
    }

    // 2. 60-second refresh cooldown after completion
    const cooldownKey = `jrn_cool_${randomUUID().slice(0, 6)}#PNBE#NDLS#2026-12-18`;
    const cInit = await cacheRepo.tryClaimRefresh({
      claimKey: cooldownKey,
      claimToken: 'cool_1',
      nowUtcIso: '2026-12-18T12:00:00.000Z',
      claimExpiresAtUtc: '2026-12-18T12:00:30.000Z',
      minCooldownSeconds: 60,
    });
    expect(cInit.acquired).toBe(true);
    expect(
      await cacheRepo.completeRefreshClaim({
        claimKey: cooldownKey,
        claimToken: 'cool_1',
        nowUtcIso: '2026-12-18T12:00:05.000Z',
        nextAllowedRefreshAtUtc: '2026-12-18T12:01:00.000Z',
        ttlEpochSeconds: claimBaseEpoch + 3600,
      })
    ).toBe(true);

    const duringCooldown = await cacheRepo.tryClaimRefresh({
      claimKey: cooldownKey,
      claimToken: 'cool_2',
      nowUtcIso: '2026-12-18T12:00:45.000Z',
      claimExpiresAtUtc: '2026-12-18T12:01:15.000Z',
      minCooldownSeconds: 60,
    });
    expect(duringCooldown.acquired).toBe(false);
    expect(duringCooldown.reason).toBe('COOLDOWN_ACTIVE');

    const afterCooldown = await cacheRepo.tryClaimRefresh({
      claimKey: cooldownKey,
      claimToken: 'cool_3',
      nowUtcIso: '2026-12-18T12:01:05.000Z',
      claimExpiresAtUtc: '2026-12-18T12:01:35.000Z',
      minCooldownSeconds: 60,
    });
    expect(afterCooldown.acquired).toBe(true);

    // 3. Abandoned 30-second claim expiry recovery + stale-worker token rejection
    const abandonedKey = `jrn_abnd_${randomUUID().slice(0, 6)}#PNBE#NDLS#2026-12-18`;
    expect(
      (
        await cacheRepo.tryClaimRefresh({
          claimKey: abandonedKey,
          claimToken: 'stale_owner_tok',
          nowUtcIso: '2026-12-18T12:00:00.000Z',
          claimExpiresAtUtc: '2026-12-18T12:00:30.000Z',
          minCooldownSeconds: 60,
        })
      ).acquired
    ).toBe(true);

    const blockedMidLease = await cacheRepo.tryClaimRefresh({
      claimKey: abandonedKey,
      claimToken: 'early_challenger_tok',
      nowUtcIso: '2026-12-18T12:00:15.000Z',
      claimExpiresAtUtc: '2026-12-18T12:00:45.000Z',
      minCooldownSeconds: 60,
    });
    expect(blockedMidLease.acquired).toBe(false);
    expect(blockedMidLease.reason).toBe('IN_FLIGHT_CONFLICT');

    const recoveredAfter30s = await cacheRepo.tryClaimRefresh({
      claimKey: abandonedKey,
      claimToken: 'new_owner_tok',
      nowUtcIso: '2026-12-18T12:00:35.000Z',
      claimExpiresAtUtc: '2026-12-18T12:01:05.000Z',
      minCooldownSeconds: 60,
    });
    expect(recoveredAfter30s.acquired).toBe(true);

    // Old worker cannot release or complete the recovered claim
    expect(
      await cacheRepo.releaseRefreshClaim({
        claimKey: abandonedKey,
        claimToken: 'stale_owner_tok',
      })
    ).toBe(false);
    expect(
      await cacheRepo.completeRefreshClaim({
        claimKey: abandonedKey,
        claimToken: 'stale_owner_tok',
        nowUtcIso: '2026-12-18T12:00:36.000Z',
        nextAllowedRefreshAtUtc: '2026-12-18T12:01:36.000Z',
        ttlEpochSeconds: claimBaseEpoch + 3600,
      })
    ).toBe(false);
  });

  it('enforces atomic B4 proof campaign cap across 10 concurrent consumers, monthly reserve protection, and restart persistence on DynamoDB Local', async () => {
    const writer = createDynamoRepos(docClient, tempTableName);
    const reader = createDynamoRepos(docClient, tempTableName);
    const nowUtc = '2026-12-18T10:00:00.000Z';
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowUtc), 14);

    // Sync isolated budget cycle: 58/500 used, reserve 150 -> effective 350, usable 292.
    await writer.budget.syncFromProvider({
      cycleKey,
      used: 58,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-18T09:59:00.000Z',
    });

    // Begin campaign with cap = 3 without disk metadata (null) to test isolated DynamoDB table cleanly.
    const started = await beginProofCampaign(
      { cap: 3, confirm: true, tableName: tempTableName, runId: 'b4_ddb_test_run' },
      {
        budgetRepo: writer.budget,
        proofCampaignRepo: writer.proofCampaign!,
        metadataPath: null,
        now: () => new Date(nowUtc),
      }
    );
    expect(started.campaign.status).toBe('OPEN');
    expect(started.campaign.baselineMonthlyUsed).toBe(58);

    // Restart simulation: fresh reader repo sees OPEN campaign and prevents second begin().
    const reloaded = await reader.proofCampaign!.get('B4');
    expect(reloaded?.runId).toBe('b4_ddb_test_run');
    await expect(
      beginProofCampaign(
        { cap: 2, confirm: true, tableName: tempTableName },
        {
          budgetRepo: reader.budget,
          proofCampaignRepo: reader.proofCampaign!,
          metadataPath: null,
          now: () => new Date(nowUtc),
        }
      )
    ).rejects.toThrow(/already OPEN/i);

    // Consume 2 slots sequentially across different paths (preflight + monitoring) -> remaining = 1.
    const preflightGuard = new ProofRequestGuard({
      budgetRepo: writer.budget,
      proofCampaignRepo: writer.proofCampaign,
      expectedRunId: 'b4_ddb_test_run',
      enableLiveRailRadar: true,
      metadataPath: null,
      category: 'preflight',
      nowIso: () => nowUtc,
    });
    const monitorGuard = new ProofRequestGuard({
      budgetRepo: reader.budget,
      proofCampaignRepo: reader.proofCampaign,
      expectedRunId: 'b4_ddb_test_run',
      enableLiveRailRadar: true,
      metadataPath: null,
      category: 'monitoring',
      nowIso: () => nowUtc,
    });
    expect((await preflightGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(true);
    expect((await monitorGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(true);

    // Race 10 concurrent consumers across fresh DynamoRepo instances for the LAST 1 allowance (slot #3)!
    const contenders = Array.from({ length: 10 }, (_, idx) => {
      const procRepos = createDynamoRepos(docClient, tempTableName);
      return new ProofRequestGuard({
        budgetRepo: procRepos.budget,
        proofCampaignRepo: procRepos.proofCampaign,
        expectedRunId: 'b4_ddb_test_run',
        enableLiveRailRadar: true,
        metadataPath: null,
        category: idx % 2 === 0 ? 'alternatives' : 'monitoring',
        nowIso: () => nowUtc,
      });
    });

    const raceResults = await Promise.all(
      contenders.map((g) => g.tryConsume(cycleKey, 500, 150, { requireSynced: true }))
    );
    const winners = raceResults.filter((r) => r.allowed);
    const losers = raceResults.filter((r) => !r.allowed);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);

    const postCampaign = await reader.proofCampaign!.get('B4');
    const postBudget = await reader.budget.get(cycleKey, 500, 150);
    expect(postCampaign?.usedAttempts).toBe(3);
    expect(postBudget.used).toBe(61); // 58 + exact 3 consumed, never 62+!

    // End campaign and confirm subsequent call fails closed without touching monthly budget.
    const ended = await endProofCampaign(
      { confirm: true, runId: 'b4_ddb_test_run', endReason: 'TEST_DONE' },
      { proofCampaignRepo: writer.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
    );
    expect(ended.status).toBe('CLOSED');
    const afterEnd = await monitorGuard.tryConsume(cycleKey, 500, 150, { requireSynced: true });
    expect(afterEnd.allowed).toBe(false);
    expect(monitorGuard.lastDenialReason).toBe('PROOF_CAMPAIGN_CLOSED');
    expect((await reader.budget.get(cycleKey, 500, 150)).used).toBe(61);
  });

  it('Fix A7: preserves cumulative usedAttempts and byPath across same-cycle reopen, rejects exhausted reopen, resets on new cycle, and guards concurrent begin/reserve on DynamoDB Local', async () => {
    const tableA = createDynamoRepos(docClient, tempTableName);
    const tableB = createDynamoRepos(docClient, tempTableName);
    const t0 = new Date('2026-12-18T14:00:00.000Z');
    const t1 = new Date('2026-12-18T14:15:00.000Z');
    const cycleKey = resolveBudgetCycleKey(toIstIso(t0.toISOString()), 14);

    // Budget was set to 61 in previous test or freshly ensure current cycle has plenty of headroom
    const curBudget = await tableA.budget.get(cycleKey, 500, 150);
    if (!curBudget.isSynced) {
      await tableA.budget.syncFromProvider({
        cycleKey,
        used: 20,
        limit: 500,
        reserveFloor: 150,
        syncedAtIso: t0.toISOString(),
      });
    }

    // Previous test closed campaign at usedAttempts=3 (preflight: 1, monitoring: 2 or similar from contenders).
    // Verify same-cycle reopen with cap=5 carries forward cumulative usedAttempts=3 -> only 2 new slots remain!
    const reopened = await beginProofCampaign(
      { cap: 5, confirm: true, tableName: tempTableName, runId: 'b4_ddb_reopen_same_cycle' },
      {
        budgetRepo: tableA.budget,
        proofCampaignRepo: tableA.proofCampaign!,
        metadataPath: null,
        now: () => t0,
      }
    );
    expect(reopened.campaign.usedAttempts).toBe(3);
    expect(reopened.effectiveAllowance).toBe(2);

    // Concurrent race of 5 consumers for those final 2 slots -> exact 2 winners, cumulative usedAttempts === 5
    const guards = Array.from({ length: 5 }, (_, idx) => {
      const r = createDynamoRepos(docClient, tempTableName);
      return new ProofRequestGuard({
        budgetRepo: r.budget,
        proofCampaignRepo: r.proofCampaign,
        expectedRunId: 'b4_ddb_reopen_same_cycle',
        enableLiveRailRadar: true,
        metadataPath: null,
        category: idx % 2 === 0 ? 'preflight' : 'alternatives',
        nowIso: () => t0.toISOString(),
      });
    });
    const results = await Promise.all(
      guards.map((g) => g.tryConsume(cycleKey, 500, 150, { requireSynced: true }))
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(2);
    expect((await tableB.proofCampaign!.get('B4'))?.usedAttempts).toBe(5);

    await endProofCampaign(
      { confirm: true, runId: 'b4_ddb_reopen_same_cycle', endReason: 'PHASE_END' },
      { proofCampaignRepo: tableA.proofCampaign!, metadataPath: null, now: () => t1 }
    );

    // Reopening in the SAME cycle with cap <= 5 (already at usedAttempts=5) MUST be rejected!
    await expect(
      beginProofCampaign(
        { cap: 5, confirm: true, tableName: tempTableName, runId: 'b4_ddb_reopen_exhausted' },
        {
          budgetRepo: tableA.budget,
          proofCampaignRepo: tableA.proofCampaign!,
          metadataPath: null,
          now: () => t1,
        }
      )
    ).rejects.toThrow(/exhausted|5/i);

    // Concurrent begin attempts in a genuinely NEW cycleKey -> exact 1 succeeds, counter resets to 0
    const nextCycleDate = new Date('2027-01-15T10:00:00.000Z');
    const nextCycle = resolveBudgetCycleKey(toIstIso(nextCycleDate.toISOString()), 14);
    await tableA.budget.syncFromProvider({
      cycleKey: nextCycle,
      used: 5,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nextCycleDate.toISOString(),
    });
    const beginRace = await Promise.allSettled([
      beginProofCampaign(
        { cap: 8, confirm: true, tableName: tempTableName, runId: 'b4_ddb_new_cycle_1' },
        {
          budgetRepo: tableA.budget,
          proofCampaignRepo: tableA.proofCampaign!,
          metadataPath: null,
          now: () => nextCycleDate,
        }
      ),
      beginProofCampaign(
        { cap: 8, confirm: true, tableName: tempTableName, runId: 'b4_ddb_new_cycle_2' },
        {
          budgetRepo: tableB.budget,
          proofCampaignRepo: tableB.proofCampaign!,
          metadataPath: null,
          now: () => nextCycleDate,
        }
      ),
    ]);
    const succeededBegins = beginRace.filter((r) => r.status === 'fulfilled');
    const rejectedBegins = beginRace.filter((r) => r.status === 'rejected');
    expect(succeededBegins).toHaveLength(1);
    expect(rejectedBegins).toHaveLength(1);
    if (succeededBegins[0]?.status === 'fulfilled') {
      expect(succeededBegins[0].value.campaign.usedAttempts).toBe(0);
      expect(succeededBegins[0].value.campaign.byPath).toEqual({
        monitoring: 0,
        alternatives: 0,
        preflight: 0,
        other: 0,
      });
    }
  });

  it('Fix A (A8): enforces transactional prohibition against historical fixture collection during OPEN B4 campaign on DynamoDB Local', async () => {
    const reposA = createDynamoRepos(docClient, tempTableName);
    const reposB = createDynamoRepos(docClient, tempTableName);
    const nowUtc = '2027-02-18T10:00:00.000Z';
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowUtc), 14);

    // Ensure clean CLOSED baseline on shared B4 key from prior tests
    const prior = await reposA.proofCampaign!.get('B4');
    if (prior?.status === 'OPEN') {
      await endProofCampaign(
        { confirm: true, runId: prior.runId, endReason: 'RESET_FOR_A8' },
        { proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
      );
    }

    await reposA.budget.syncFromProvider({
      cycleKey,
      used: 15,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2027-02-18T09:55:00.000Z',
    });

    // 1. Outside OPEN B4 campaign, historical budget reservation succeeds atomically via TransactWrite
    const outsideRes = await reposA.budget.tryConsume(cycleKey, 500, 150, {
      requireSynced: true,
      rejectIfProofCampaignOpen: true,
      campaignKey: 'B4',
    });
    expect(outsideRes.allowed).toBe(true);
    expect((await reposB.budget.get(cycleKey, 500, 150)).used).toBe(16);

    // 2. Open B4 campaign
    await beginProofCampaign(
      { cap: 5, confirm: true, tableName: tempTableName, runId: 'b4_ddb_a8_open' },
      { budgetRepo: reposA.budget, proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
    );

    // 3. Atomic DynamoDB budget reservation with rejectIfProofCampaignOpen MUST fail closed and preserve counters
    const rejectedAtomic = await reposB.budget.tryConsume(cycleKey, 500, 150, {
      requireSynced: true,
      rejectIfProofCampaignOpen: true,
      campaignKey: 'B4',
    });
    expect(rejectedAtomic.allowed).toBe(false);
    expect(rejectedAtomic.reason).toBe('PROOF_CAMPAIGN_ACTIVE');
    expect((await reposA.budget.get(cycleKey, 500, 150)).used).toBe(16);
    expect((await reposA.proofCampaign!.get('B4'))?.usedAttempts).toBe(0);

    // 4. Full runFixtureCollection during OPEN B4 rejects with 0 HTTP calls & 0 mutations
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'fogmode-ddb-a8-'));
    let httpCalls = 0;
    try {
      await expect(
        runFixtureCollection(
          { dates: ['2027-02-17'], confirm: true, maxRequests: 2, minIntervalMs: 0 },
          {
            budgetRepo: reposB.budget,
            proofCampaignRepo: reposB.proofCampaign,
            proofMetadataPath: null,
            privateDir: tmpDir,
            enableLiveRailRadar: true,
            apiKey: 'fake_ddb_collector_key',
            now: () => new Date(nowUtc),
            fetchImpl: async () => {
              httpCalls += 1;
              return new Response('{}', { status: 200 });
            },
          }
        )
      ).rejects.toBeInstanceOf(CollectorPreconditionError);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    expect(httpCalls).toBe(0);
    expect((await reposA.budget.get(cycleKey, 500, 150)).used).toBe(16);
    expect((await reposA.proofCampaign!.get('B4'))?.usedAttempts).toBe(0);

    // 5. Concurrent race between historical tryConsume and endProofCampaign/beginProofCampaign preserves invariant
    await endProofCampaign(
      { confirm: true, runId: 'b4_ddb_a8_open', endReason: 'A8_RACE_PREP' },
      { proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
    );
    const [histRace, beginRace] = await Promise.allSettled([
      reposB.budget.tryConsume(cycleKey, 500, 150, {
        requireSynced: true,
        rejectIfProofCampaignOpen: true,
        campaignKey: 'B4',
      }),
      beginProofCampaign(
        { cap: 5, confirm: true, tableName: tempTableName, runId: 'b4_ddb_a8_race' },
        { budgetRepo: reposA.budget, proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
      ),
    ]);
    const finalBudget = await reposA.budget.get(cycleKey, 500, 150);
    if (beginRace.status === 'fulfilled') {
      expect(finalBudget.used).toBe(beginRace.value.campaign.baselineMonthlyUsed);
      expect(histRace.status).toBe('fulfilled');
      if (histRace.status === 'fulfilled' && histRace.value.allowed) {
        expect(finalBudget.used).toBe(17);
      } else {
        expect(finalBudget.used).toBe(16);
      }
    } else {
      expect(histRace.status).toBe('fulfilled');
      expect(histRace.status === 'fulfilled' && histRace.value.allowed).toBe(true);
      expect(finalBudget.used).toBe(17);
    }
    const postRaceCampaign = await reposA.proofCampaign!.get('B4');
    if (postRaceCampaign?.status === 'OPEN') {
      await endProofCampaign(
        { confirm: true, runId: postRaceCampaign.runId, endReason: 'A8_DONE' },
        { proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
      );
    }
  });

  it('Fix B (B10): rejects stale latched run ID and stale provider across closed campaign A -> open campaign B on DynamoDB Local', async () => {
    const reposA = createDynamoRepos(docClient, tempTableName);
    const reposB = createDynamoRepos(docClient, tempTableName);
    const nowUtc = '2027-03-18T10:00:00.000Z';
    const cycleKey = resolveBudgetCycleKey(toIstIso(nowUtc), 14);

    const prior = await reposA.proofCampaign!.get('B4');
    if (prior?.status === 'OPEN') {
      await endProofCampaign(
        { confirm: true, runId: prior.runId, endReason: 'RESET_FOR_B10' },
        { proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
      );
    }

    await reposA.budget.syncFromProvider({
      cycleKey,
      used: 25,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2027-03-18T09:55:00.000Z',
    });

    // Open Campaign A (cap=4)
    await beginProofCampaign(
      { cap: 4, confirm: true, tableName: tempTableName, runId: 'b4_ddb_stale_A' },
      { budgetRepo: reposA.budget, proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
    );

    // 1. Guard without explicit expectedRunId latches A on first valid reservation
    const staleGuardA = new ProofRequestGuard({
      budgetRepo: reposA.budget,
      proofCampaignRepo: reposA.proofCampaign,
      enableLiveRailRadar: true,
      metadataPath: null,
      category: 'monitoring',
      nowIso: () => nowUtc,
    });
    expect((await staleGuardA.tryConsume(cycleKey, 500, 150, { requireSynced: true })).allowed).toBe(true);
    expect(staleGuardA.boundCampaignRunId).toBe('b4_ddb_stale_A');

    // 2. Provider initialized via resolveSnapshotProvider during A (without proofRunId) also binds to A
    let httpCalls = 0;
    const staleProviderA = await resolveSnapshotProvider({
      providerMode: 'live',
      profile: 'aws-local',
      enableLiveRailRadar: true,
      apiKey: 'fake_ddb_live_key',
      budgetRepo: reposA.budget,
      proofCampaignRepo: reposA.proofCampaign,
      proofMetadataPath: null,
      minRequestIntervalMs: 0,
      nowIso: nowUtc,
      fetchImpl: (async () => {
        httpCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              trainNumber: '12367',
              startDate: '2027-03-18',
              lastUpdatedAt: '2027-03-18T15:20:00+05:30',
              route: [
                {
                  stationCode: 'PNBE',
                  isHalt: true,
                  scheduledArrival: '2027-03-18T15:00:00+05:30',
                  actualArrival: '2027-03-18T15:10:00+05:30',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });

    // End A (usedAttempts=1) and open B (cap=4) in the same cycle -> 3 cumulative slots remain
    await endProofCampaign(
      { confirm: true, runId: 'b4_ddb_stale_A', endReason: 'ROTATE_B10' },
      { proofCampaignRepo: reposA.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
    );
    const begunB = await beginProofCampaign(
      { cap: 4, confirm: true, tableName: tempTableName, runId: 'b4_ddb_stale_B' },
      { budgetRepo: reposB.budget, proofCampaignRepo: reposB.proofCampaign!, metadataPath: null, now: () => new Date(nowUtc) }
    );
    expect(begunB.campaign.usedAttempts).toBe(1);
    expect(begunB.effectiveAllowance).toBe(3);

    // 3. Stale guard, stale provider, and direct stale tryConsumeWithBudget all fail atomically against B
    const guardRej = await staleGuardA.tryConsume(cycleKey, 500, 150, { requireSynced: true });
    expect(guardRej.allowed).toBe(false);
    expect(staleGuardA.lastDenialReason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');

    await expect(staleProviderA.getSnapshot('12367', '2027-03-18', nowUtc)).rejects.toThrow(
      BudgetProtectedError
    );

    const directStale = await reposB.proofCampaign!.tryConsumeWithBudget({
      campaignKey: 'B4',
      expectedRunId: 'b4_ddb_stale_A',
      cycleKey,
      limit: 500,
      reserveFloor: 150,
      category: 'monitoring',
      nowUtcIso: nowUtc,
    });
    expect(directStale.allowed).toBe(false);
    expect(directStale.reason).toBe('PROOF_CAMPAIGN_RUN_ID_MISMATCH');

    expect(httpCalls).toBe(0);
    expect((await reposB.budget.get(cycleKey, 500, 150)).used).toBe(26);
    expect((await reposB.proofCampaign!.get('B4'))?.usedAttempts).toBe(1);

    // 4. Fresh provider constructed against B succeeds cleanly up to cumulative cap=4
    const freshProviderB = await resolveSnapshotProvider({
      providerMode: 'live',
      profile: 'aws-local',
      enableLiveRailRadar: true,
      apiKey: 'fake_ddb_live_key',
      budgetRepo: reposB.budget,
      proofCampaignRepo: reposB.proofCampaign,
      proofMetadataPath: null,
      minRequestIntervalMs: 0,
      nowIso: nowUtc,
      fetchImpl: (async () => {
        httpCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              trainNumber: '12367',
              startDate: '2027-03-18',
              lastUpdatedAt: '2027-03-18T15:20:00+05:30',
              route: [
                {
                  stationCode: 'PNBE',
                  isHalt: true,
                  scheduledArrival: '2027-03-18T15:00:00+05:30',
                  actualArrival: '2027-03-18T15:10:00+05:30',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    const snap = await freshProviderB.getSnapshot('12367', '2027-03-18', nowUtc);
    expect(snap?.trainNumber).toBe('12367');
    expect(httpCalls).toBe(1);
    expect((await reposB.budget.get(cycleKey, 500, 150)).used).toBe(27);
    expect((await reposB.proofCampaign!.get('B4'))?.usedAttempts).toBe(2);
  });

  it('B7.6 DynamoDB parity: filters REJECTED evaluations from paginated history, keeps internal RISK# audit, and keeps summary + /risk aligned across TTL expiry and 16m staleness', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const jId = `j_b76_ddb_${randomUUID().slice(0, 6)}`;
    const t0 = '2026-12-17T12:00:00+05:30';
    await repos.journeys.create({
      ...makeJourney(jId, t0),
      dataMode: 'LIVE',
      createdAt: t0,
      updatedAt: t0,
    });

    let tickClock = t0;
    let snaps: Record<string, TrainSnapshot> = {
      '12367': {
        trainNumber: '12367',
        startDate: '2026-12-10',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: t0,
        fetchedAt: t0,
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-10T12:20:00+05:30',
            arrival: { at: '2026-12-10T12:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        trainNumber: '20801',
        startDate: '2026-12-10',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: t0,
        fetchedAt: t0,
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-10T13:50:00+05:30',
            departure: { at: '2026-12-10T13:50:00+05:30', provenance: 'predicted' },
          },
        ],
      },
    };
    const coord = {
      providerLabel: 'LIVE' as const,
      async getOrFetch(opts: { trainNumber: string }) {
        const s = snaps[opts.trainNumber]!;
        await repos.snapshots.put(s, Math.floor(Date.parse(tickClock) / 1000) + 300);
        return { snapshot: s, origin: 'live' as const };
      },
    } as unknown as SnapshotCoordinator;

    // Note: train dates are 2026-12-10 while clock is 2026-12-17 -> use consistent 2026-12-17 train timings
    snaps['12367']!.calls[0]!.scheduledArrival = '2026-12-17T12:20:00+05:30';
    snaps['12367']!.calls[0]!.arrival = { at: '2026-12-17T12:20:00+05:30', provenance: 'predicted' };
    snaps['20801']!.calls[0]!.scheduledDeparture = '2026-12-17T13:50:00+05:30';
    snaps['20801']!.calls[0]!.departure = { at: '2026-12-17T13:50:00+05:30', provenance: 'predicted' };

    // 1. Tick 0 (T0): SAFE accepted
    await runMonitorTick({ scheduledAt: t0 }, { repos, coordinator: coord, nowIso: () => t0 });

    // 2. Tick 1 (T0+10m): cached/observed departed triggers CACHED_READ_NO_ESTIMATED_MISS -> REJECTED
    const t1 = '2026-12-17T12:10:00+05:30';
    tickClock = t1;
    snaps = {
      '12367': snaps['12367']!,
      '20801': {
        ...snaps['20801']!,
        sourceUpdatedAt: t0,
        fetchedAt: t1,
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T13:50:00+05:30',
            departure: { at: '2026-12-17T12:04:00+05:30', provenance: 'observed' },
          },
        ],
      },
    };
    await runMonitorTick({ scheduledAt: t1 }, { repos, coordinator: coord, nowIso: () => t1 });

    // Append legacy row (undefined disposition) and 3 extra REJECTED rows to verify DDB filtered pagination
    const histTtl = Math.floor(Date.parse(t1) / 1000) + 7 * 24 * 3600;
    for (let i = 0; i < 3; i++) {
      await repos.risks.append(
        {
          journeyId: jId,
          evaluatedAt: `2026-12-17T12:11:0${i}+05:30`,
          evaluation: {
            level: 'CRITICAL',
            reasons: ['CRITICAL_MARGIN_NEGATIVE'],
            dataLabel: 'LIVE',
            evaluatedAt: `2026-12-17T12:11:0${i}+05:30`,
            sourceUpdatedAtA: t0,
            sourceUpdatedAtB: t0,
            stale: false,
          },
          decisionReason: 'CACHED_READ_NO_ESTIMATED_MISS',
          assessmentDisposition: 'REJECTED',
          notified: false,
        },
        histTtl
      );
    }
    await repos.risks.append(
      {
        journeyId: jId,
        evaluatedAt: '2026-12-17T12:12:00+05:30',
        evaluation: {
          level: 'WATCH',
          reasons: ['WATCH_BUFFER_TIGHT'],
          dataLabel: 'LIVE',
          evaluatedAt: '2026-12-17T12:12:00+05:30',
          sourceUpdatedAtA: t0,
          sourceUpdatedAtB: t0,
          stale: false,
        },
        decisionReason: 'LEGACY_PRE_B76',
        notified: false,
      },
      histTtl
    );

    const rawAudit = await repos.risks.listByJourney(jId, 50, Math.floor(Date.parse(t1) / 1000));
    expect(rawAudit).toHaveLength(6);
    expect(rawAudit.filter((r) => r.assessmentDisposition === 'REJECTED')).toHaveLength(4);

    const histPaged = await getJourneyHistory(jId, repos, { nowIso: t1, limit: 2 });
    expect(histPaged.history.map((h) => h.decisionReason)).toEqual([
      'INITIAL_BASELINE_SAFE',
      'LEGACY_PRE_B76',
    ]);

    // 3. Summary & /risk parity at T0+15m (still SAFE, even after 300s snapshot TTL expiry) & T0+16m (UNKNOWN STALE_DATA)
    const t15 = '2026-12-17T12:15:00+05:30';
    const sum15 = await getJourneySummary(jId, repos, { nowIso: t15 });
    const risk15 = await getJourneyRisk(jId, repos, { nowIso: t15 });
    expect(sum15.currentRisk.evaluation.level).toBe('SAFE');
    expect(sum15.trainASummary.ageMinutes).toBe(15);
    expect(sum15.trainBSummary.interchangeCall?.departure?.at).toBe('2026-12-17T13:50:00+05:30');
    expect(risk15.evaluation.level).toBe('SAFE');
    expect(risk15.evaluation.ageMinutesB).toBe(15);

    const t16 = '2026-12-17T12:16:00+05:30';
    const sum16 = await getJourneySummary(jId, repos, { nowIso: t16 });
    const risk16 = await getJourneyRisk(jId, repos, { nowIso: t16 });
    expect(sum16.currentRisk.evaluation.level).toBe('UNKNOWN');
    expect(sum16.currentRisk.evaluation.stale).toBe(true);
    expect(sum16.currentRisk.evaluation.reasons).toContain('STALE_DATA');
    expect(risk16.evaluation.level).toBe('UNKNOWN');
    expect(risk16.evaluation.evaluatedAt).toBe(sum16.currentRisk.evaluation.evaluatedAt);
    expect(risk16.evaluation.evaluatedAt).toBe(t0);
    expect(risk16.evaluation.projectedAt).toBe(t16);
  });

  it('B7.6A DynamoDB parity: cursor pagination across bounded pages and legacy rejected history filtering', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const jId = `j_b76a_ddb_${randomUUID().slice(0, 6)}`;
    const baseMs = Date.parse('2026-12-17T10:00:00+05:30');
    const ttl = Math.floor(baseMs / 1000) + 7 * 86400;
    await repos.journeys.create({
      ...makeJourney(jId, '2026-12-17T10:00:00+05:30'),
      dataMode: 'LIVE',
      createdAt: '2026-12-17T10:00:00+05:30',
      updatedAt: '2026-12-17T10:00:00+05:30',
    });

    const add = (offsetSec: number, decisionReason: string, disp?: 'ACCEPTED' | 'REJECTED') => {
      const iso = new Date(baseMs + offsetSec * 1000).toISOString();
      return repos.risks.append(
        {
          journeyId: jId,
          evaluatedAt: iso,
          evaluation: { level: 'SAFE', reasons: [], dataLabel: 'LIVE', evaluatedAt: iso, stale: false },
          decisionReason,
          ...(disp ? { assessmentDisposition: disp } : {}),
          notified: false,
        },
        ttl
      );
    };

    await add(0, 'INITIAL_BASELINE_SAFE', 'ACCEPTED');
    await add(1, 'STEADY_SAFE'); // legitimate legacy silent
    await add(2, 'CACHED_READ_NO_CLEARANCE'); // legacy rejected without disposition
    for (let i = 3; i <= 8; i++) {
      await add(i, 'CACHED_READ_NO_CLEARANCE', 'REJECTED');
    }

    // Bounded scan (maxRawPages=1, pageSize=5) returns truncated + nextCursor, then continuation returns accepted + legacy silent
    const p1 = await getJourneyHistory(jId, repos, {
      nowIso: '2026-12-17T11:00:00+05:30',
      limit: 10,
      maxRawPages: 1,
      pageSize: 5,
    });
    expect(p1.history).toEqual([]);
    expect(p1.historyHasMore).toBe(true);
    expect(p1.historyNextCursor).toBeTruthy();

    const p2 = await getJourneyHistory(jId, repos, {
      nowIso: '2026-12-17T11:00:00+05:30',
      limit: 10,
      cursor: p1.historyNextCursor,
      maxRawPages: 2,
      pageSize: 5,
    });
    expect(p2.history.map((h) => h.decisionReason)).toEqual([
      'INITIAL_BASELINE_SAFE',
      'STEADY_SAFE',
    ]);
    expect(p2.historyHasMore).toBe(false);
  });
});
