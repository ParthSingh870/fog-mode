import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Journey, RiskEvaluation, TrainSnapshot } from '../../shared/types';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';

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
    expect(stopped?.status).toBe('STOPPED');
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

    expect(await repos.snapshots.put(liveSnap, nowEpoch + 600)).toBe(true);
    // Identical sourceUpdatedAt rejected
    expect(await repos.snapshots.put(liveSnap, nowEpoch + 600)).toBe(false);
    // Older sourceUpdatedAt rejected
    expect(
      await repos.snapshots.put(
        { ...liveSnap, sourceUpdatedAt: '2026-12-10T17:05:00+05:30' },
        nowEpoch + 600
      )
    ).toBe(false);

    // SIMULATED and RECORDED stored separately without contaminating LIVE
    expect(
      await repos.snapshots.put(
        { ...liveSnap, label: 'SIMULATED', source: 'simulated' },
        nowEpoch + 600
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
});
