import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Journey, TrainSnapshot } from '../../shared/types';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { resolveBudgetCycleKey } from '../repositories/timeUtils';
import { createMonitorTickHandler } from '../handlers/monitorTick';
import { InvalidMonitorTickError, resolveLogicalTick, runMonitorTick } from './monitorService';
import { FakeSink } from './notificationSink';
import { SimulatedProvider, SnapshotCoordinator } from './snapshotProviders';
import type { ITelegramClient } from './telegramClient';
import { evaluateWatchdogHealth } from './watchdogHealth';

function makeJourney(id: string, nextCheckAt = '2026-12-17T16:00:00+05:30'): Journey {
  return {
    journeyId: id,
    tokenHash: `hash_${id}`,
    trainANumber: '12367',
    trainADate: '2026-12-17',
    trainBNumber: '20801',
    trainBDate: '2026-12-17',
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
    createdAt: '2026-12-17T15:00:00+05:30',
    updatedAt: '2026-12-17T15:00:00+05:30',
  };
}

describe('monitorService, budget sync, watchdog & partial batch isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T16:05:00+05:30'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });
  const nowIso = '2026-12-17T16:05:00+05:30';

  function setupSimProvider(gapMinutes = 40): SimulatedProvider {
    const sim = new SimulatedProvider();
    const etaA = '2026-12-17T16:00:00+05:30';
    // etdB uses predicted provenance (+3 min buffer), so offset by +3m to keep same pessimistic margin
    const etdB = new Date(Date.parse(etaA) + (gapMinutes + 3) * 60_000).toISOString();
    sim.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: etaA, provenance: 'observed' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    });
    sim.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: etdB, provenance: 'predicted' } }],
      sourceUpdatedAt: nowIso,
      fetchedAt: nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    });
    return sim;
  }

  it('evaluates only due active journeys, persists history & current/previousRisk, and deduplicates duplicate/out-of-order ticks', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create(makeJourney('j_due', '2026-12-17T16:00:00+05:30'));
    await repos.journeys.create(makeJourney('j_future', '2026-12-17T18:00:00+05:30'));
    await repos.journeys.create({
      ...makeJourney('j_stopped', '2026-12-17T16:00:00+05:30'),
      status: 'STOPPED',
    });

    const sink = new FakeSink();
    const sim = setupSimProvider(40); // margin 15 -> WATCH
    const deps = {
      repos,
      coordinator: new SnapshotCoordinator(repos.snapshots, sim),
      notificationSink: sink,
      nowIso: () => nowIso,
    };

    const s1 = await runMonitorTick({ scheduledAt: '2026-12-17T16:05:00+05:30' }, deps);
    expect(s1.dueCount).toBe(1);
    expect(s1.processedCount).toBe(1);
    // Phase 4A requires 2 consecutive fresh evaluations before confirming WATCH
    expect(s1.intentsClaimedCount).toBe(0);
    expect(sink.intents).toHaveLength(0);

    const updated = await repos.journeys.getById('j_due');
    expect(updated?.lastRisk?.level).toBe('WATCH');
    expect(updated?.alertState.pendingWatchCount).toBe(1);
    expect(updated?.lastCheckedAt).toBe(nowIso);
    expect((await repos.risks.listByJourney('j_due')).length).toBe(1);

    // Duplicate logical tick (same scheduledAt, even if delivered later with different SQS MessageId)
    await repos.journeys.updateAfterEvaluation('j_due', {
      leaseToken: (await repos.journeys.claimLease(
        'j_due',
        'test',
        '2026-12-17T16:30:00+05:30',
        '2026-12-17T16:31:00+05:30'
      )) ?? '',
      nowIso: '2026-12-17T16:30:00+05:30',
      alertState: updated!.alertState,
      lastRisk: updated!.lastRisk!,
      nextCheckAt: '2026-12-17T16:00:00+05:30', // force due again to test tick dedupe
      updatedAt: '2026-12-17T16:30:00+05:30',
    }).catch(() => {});

    // Even if journey is made due again, duplicate tickId & out-of-order older tick are skipped
    const j2 = makeJourney('j_dedupe', '2026-12-17T16:00:00+05:30');
    await repos.journeys.create(j2);
    await runMonitorTick({ scheduledAt: '2026-12-17T16:05:00+05:30' }, deps);
    // Out-of-order older tick
    const jAfter = await repos.journeys.getById('j_dedupe');
    expect(jAfter?.lastProcessedTickId).toBe('tick_2026-12-17T10:35');
    // Reset nextCheckAt directly in a fresh journey with older scheduledAt
    await repos.journeys.create({
      ...makeJourney('j_ooo', '2026-12-17T16:00:00+05:30'),
      lastTickScheduledAt: '2026-12-17T10:40:00.000Z',
    });
    const oooSummary = await runMonitorTick(
      { scheduledAt: '2026-12-17T16:05:00+05:30' },
      deps
    );
    expect(oooSummary.skippedDuplicateOrStaleCount).toBeGreaterThanOrEqual(1);
    expect(await repos.risks.listByJourney('j_ooo')).toEqual([]);
  });

  it('prevents successful sibling journeys from repeating side effects when another journey fails and SQS retries', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create(makeJourney('j_ok', '2026-12-17T16:00:00+05:30'));
    await repos.journeys.create({
      ...makeJourney('j_flaky', '2026-12-17T16:00:00+05:30'),
      trainANumber: '99999',
    });

    let failFlaky = true;
    const sim = setupSimProvider(20); // CRITICAL -> immediate notification intent on 1st tick under Phase 4A
    const flakyProvider = {
      label: 'SIMULATED' as const,
      name: 'flaky-sim',
      async getSnapshot(train: string, date: string, ts: string): Promise<TrainSnapshot | null> {
        if (train === '99999' && failFlaky) {
          throw new Error('Transient upstream glitch');
        }
        if (train === '99999') {
          return {
            trainNumber: '99999',
            startDate: date,
            calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T16:00:00+05:30', provenance: 'observed' } }],
            sourceUpdatedAt: nowIso,
            fetchedAt: nowIso,
            label: 'SIMULATED',
            source: 'simulated',
          };
        }
        return sim.getSnapshot(train, date, ts);
      },
    };

    const sink = new FakeSink();
    const deps = {
      repos,
      coordinator: new SnapshotCoordinator(repos.snapshots, flakyProvider),
      notificationSink: sink,
      nowIso: () => nowIso,
    };

    // First delivery: j_ok succeeds, j_flaky fails -> batchItemFailures triggers SQS retry
    const firstBatch = await createMonitorTickHandler(deps)({
      Records: [
        {
          messageId: 'sqs-msg-1',
          receiptHandle: 'rh-1',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            scheduledAt: '2026-12-17T16:05:00+05:30',
          }),
        },
      ],
    });
    expect(firstBatch.batchItemFailures).toEqual([{ itemIdentifier: 'sqs-msg-1' }]);
    expect((await repos.risks.listByJourney('j_ok')).length).toBe(1);
    expect(sink.intents.filter((i) => i.journeyId === 'j_ok')).toHaveLength(1);

    // Retry delivery (different SQS messageId, same logical scheduledAt -> same tickId)
    failFlaky = false;
    const retryBatch = await createMonitorTickHandler(deps)({
      Records: [
        {
          messageId: 'sqs-msg-2-redelivery',
          receiptHandle: 'rh-2',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            scheduledAt: '2026-12-17T16:05:00+05:30',
          }),
        },
      ],
    });
    expect(retryBatch.batchItemFailures).toEqual([]);
    // j_ok did NOT repeat history or intent; j_flaky succeeded on retry
    expect((await repos.risks.listByJourney('j_ok')).length).toBe(1);
    expect(sink.intents.filter((i) => i.journeyId === 'j_ok')).toHaveLength(1);
    expect((await repos.risks.listByJourney('j_flaky')).length).toBe(1);
  });

  it('reconciles provider budget sync monotonically and protects reserve floor 150', async () => {
    const repos = createInMemoryRepos();
    const cycleKey = resolveBudgetCycleKey(nowIso, 14);

    // Consume 5 internally
    for (let i = 0; i < 5; i++) {
      await repos.budget.tryConsume(cycleKey, 500, 150);
    }

    // Sync from dashboard: used=20, limit=500 -> updates used to 20, usableRemaining = 350 - 20 = 330
    const s1 = await repos.budget.syncFromProvider({
      cycleKey,
      used: 20,
      limit: 500,
      syncedAtIso: '2026-12-17T16:05:00+05:30',
    });
    expect(s1.updated).toBe(true);
    expect(s1.state.internalUsed).toBe(20);
    expect(s1.state.reserveFloor).toBe(150);
    expect(s1.state.usableRemaining).toBe(330);

    // Accidental smaller sync value (used=12) cannot reduce already-recorded usage (20)
    const s2 = await repos.budget.syncFromProvider({
      cycleKey,
      used: 12,
      limit: 500,
      syncedAtIso: '2026-12-17T16:06:00+05:30',
    });
    expect(s2.state.internalUsed).toBe(20);
    expect(s2.reason).toBe('CLAMPED_TO_HIGHER_INTERNAL_USAGE');

    // Stale sync timestamp is rejected
    const s3 = await repos.budget.syncFromProvider({
      cycleKey,
      used: 50,
      limit: 500,
      syncedAtIso: '2026-12-17T16:00:00+05:30',
    });
    expect(s3.updated).toBe(false);
    expect(s3.reason).toBe('STALE_SYNC_TIMESTAMP');
  });

  it('watchdog distinguishes healthy idle, stopped scheduler, stopped worker, and failing worker', () => {
    const idleHealthy = evaluateWatchdogHealth(
      {
        lastWorkerHeartbeatAt: '2026-12-17T16:04:30+05:30',
        lastTickReceivedAt: '2026-12-17T16:04:30+05:30',
        consecutiveErrors: 0,
        activeDueCount: 0,
      },
      { nowIso }
    );
    expect(idleHealthy.stalled).toBe(false);
    expect(idleHealthy.status).toBe('healthy_idle');

    const stoppedWorker = evaluateWatchdogHealth(
      {
        lastWorkerHeartbeatAt: '2026-12-17T15:50:00+05:30',
        lastTickReceivedAt: '2026-12-17T16:04:30+05:30',
        consecutiveErrors: 0,
        activeDueCount: 1,
      },
      { nowIso }
    );
    expect(stoppedWorker.stalled).toBe(true);
    expect(stoppedWorker.status).toBe('worker_unavailable');

    const stoppedScheduler = evaluateWatchdogHealth(
      {
        lastWorkerHeartbeatAt: '2026-12-17T16:04:30+05:30',
        lastTickReceivedAt: '2026-12-17T15:50:00+05:30',
        consecutiveErrors: 0,
        activeDueCount: 0,
      },
      { nowIso }
    );
    expect(stoppedScheduler.stalled).toBe(true);
    expect(stoppedScheduler.status).toBe('scheduler_stopped');

    const failingWorker = evaluateWatchdogHealth(
      {
        lastWorkerHeartbeatAt: '2026-12-17T16:04:30+05:30',
        lastTickReceivedAt: '2026-12-17T16:04:30+05:30',
        lastError: 'DynamoDB unavailable',
        consecutiveErrors: 2,
        activeDueCount: 1,
      },
      { nowIso }
    );
    expect(failingWorker.stalled).toBe(true);
    expect(failingWorker.status).toBe('worker_failing');

    const healthyActive = evaluateWatchdogHealth(
      {
        lastWorkerHeartbeatAt: '2026-12-17T16:04:50+05:30',
        lastTickReceivedAt: '2026-12-17T16:04:50+05:30',
        lastSuccessfulProcessAt: '2026-12-17T16:04:50+05:30',
        consecutiveErrors: 0,
        activeDueCount: 2,
      },
      { nowIso }
    );
    expect(healthyActive.stalled).toBe(false);
    expect(healthyActive.status).toBe('healthy_active');
  });

  it('watchdog recovers from stalled/error state once monitoring resumes cleanly', async () => {
    const repos = createInMemoryRepos();
    await repos.watchdog.recordTickReceived('2026-12-17T16:00:00+05:30');
    await repos.watchdog.recordTickError('2026-12-17T16:01:00+05:30', 'Transient error');
    const stalled = evaluateWatchdogHealth(await repos.watchdog.getState(), {
      nowIso: '2026-12-17T16:01:10+05:30',
    });
    expect(stalled.stalled).toBe(true);
    expect(stalled.status).toBe('worker_failing');

    // Monitoring resumes and succeeds
    await repos.watchdog.recordTickReceived('2026-12-17T16:05:00+05:30');
    await repos.watchdog.recordTickSuccess('2026-12-17T16:05:01+05:30', 0);
    const recovered = evaluateWatchdogHealth(await repos.watchdog.getState(), {
      nowIso: '2026-12-17T16:05:10+05:30',
    });
    expect(recovered.stalled).toBe(false);
    expect(recovered.status).toBe('healthy_idle');
  });

  it('derives identical logical tick identity across different execution UUIDs and delayed redeliveries, and rejects invalid scheduledAt', () => {
    const sched = '2026-12-17T11:42:00Z';
    const t1 = resolveLogicalTick({
      tickId: '3f8e50b8-0840-48df-88ac-9244c3627dd3',
      scheduledAt: sched,
    });
    const t2 = resolveLogicalTick({
      tickId: '99999999-aaaa-bbbb-cccc-111111111111',
      scheduledAt: sched,
    });
    expect(t1.tickId).toBe('tick_2026-12-17T11:42');
    expect(t2.tickId).toBe(t1.tickId);
    expect(t1.scheduledAt).toBe('2026-12-17T11:42:00.000Z');

    // Invalid or missing scheduledAt without SentTimestamp must throw (never use processing time)
    expect(() =>
      resolveLogicalTick({ scheduledAt: 'not-a-date' })
    ).toThrow(InvalidMonitorTickError);
    expect(() =>
      resolveLogicalTick({ scheduledAt: '<aws.scheduler.scheduled-time>' })
    ).toThrow(InvalidMonitorTickError);

    // Missing scheduledAt with immutable SQS SentTimestamp falls back deterministically to SentTimestamp
    const fromSent = resolveLogicalTick({
      scheduledAt: '<aws.scheduler.scheduled-time>',
      sqsSentTimestampMs: Date.parse('2026-12-17T11:42:05Z'),
    });
    expect(fromSent.tickId).toBe('tick_2026-12-17T11:42');
  });

  it('maintains atomic crash consistency across commitTickEvaluation without losing notification intents or duplicating writes', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create(makeJourney('j_crash', '2026-12-17T16:00:00+05:30'));
    const sim = setupSimProvider(20); // CRITICAL -> immediate notification intent on 1st tick

    let crashOnCommit = true;
    const origCommit = repos.journeys.commitTickEvaluation.bind(repos.journeys);
    repos.journeys.commitTickEvaluation = async (params) => {
      if (crashOnCommit) {
        throw new Error('Simulated crash during atomic transaction commit');
      }
      return origCommit(params);
    };

    const sink = new FakeSink();
    let currentNow = '2026-12-17T16:05:00+05:30';
    const deps = {
      repos,
      coordinator: new SnapshotCoordinator(repos.snapshots, sim),
      notificationSink: sink,
      nowIso: () => currentNow,
    };

    const firstAttempt = await createMonitorTickHandler(deps)({
      Records: [
        {
          messageId: 'msg-crash-1',
          receiptHandle: 'rh-1',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            tickId: 'exec-uuid-1',
            scheduledAt: '2026-12-17T16:05:00+05:30',
          }),
        },
      ],
    });
    expect(firstAttempt.batchItemFailures).toEqual([{ itemIdentifier: 'msg-crash-1' }]);
    // Zero partial writes left behind if transaction crashes before commit
    expect((await repos.risks.listByJourney('j_crash')).length).toBe(0);
    expect((await repos.notifications.listByJourney('j_crash')).length).toBe(0);

    // Delayed redelivery 2 minutes later succeeds atomically (Journey + RiskHistory + Tick + Notification)
    crashOnCommit = false;
    currentNow = '2026-12-17T16:07:00+05:30';
    const retryAttempt = await createMonitorTickHandler(deps)({
      Records: [
        {
          messageId: 'msg-crash-2-delayed',
          receiptHandle: 'rh-2',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            tickId: 'exec-uuid-2',
            scheduledAt: '2026-12-17T16:05:00+05:30',
          }),
        },
      ],
    });
    expect(retryAttempt.batchItemFailures).toEqual([]);
    expect((await repos.risks.listByJourney('j_crash')).length).toBe(1);
    expect((await repos.notifications.listByJourney('j_crash')).length).toBe(1);
    expect((await repos.journeys.getById('j_crash'))?.lastRisk?.level).toBe('CRITICAL');
    expect((await repos.journeys.getById('j_crash'))?.lastProcessedTickId).toBe(
      'tick_2026-12-17T10:35'
    );

    // Duplicate redelivery of same logical minute creates zero duplicates
    const dupAttempt = await createMonitorTickHandler(deps)({
      Records: [
        {
          messageId: 'msg-crash-3-dup',
          receiptHandle: 'rh-3',
          body: JSON.stringify({
            type: 'MONITOR_TICK',
            tickId: 'exec-uuid-3',
            scheduledAt: '2026-12-17T16:05:00+05:30',
          }),
        },
      ],
    });
    expect(dupAttempt.batchItemFailures).toEqual([]);
    expect((await repos.risks.listByJourney('j_crash')).length).toBe(1);
    expect((await repos.notifications.listByJourney('j_crash')).length).toBe(1);
  });

  it('handles pre-sync budget defaults, zero-floor clamping (no negative balance), and reset boundaries', async () => {
    const repos = createInMemoryRepos();
    const beforeSync = await repos.budget.get('2026-12-14');
    expect(beforeSync.isSynced).toBe(false);
    expect(beforeSync.providerLimit).toBe(500);
    expect(beforeSync.reserveFloor).toBe(150);
    expect(beforeSync.usableRemaining).toBe(350);

    // Used > effectiveLimit must clamp usableRemaining to 0 (never negative)
    const syncedHigh = await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 410,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: '2026-12-17T17:00:00+05:30',
    });
    expect(syncedHigh.state.effectiveLimit).toBe(350);
    expect(syncedHigh.state.usableRemaining).toBe(0);
    expect(syncedHigh.state.remaining).toBe(0);

    // Reset boundary checks (day 14)
    expect(resolveBudgetCycleKey('2026-12-13T23:59:00+05:30', 14)).toBe('2026-11-14');
    expect(resolveBudgetCycleKey('2026-12-14T00:00:00+05:30', 14)).toBe('2026-12-14');
    expect(resolveBudgetCycleKey('2027-01-13T23:59:00+05:30', 14)).toBe('2026-12-14');
    expect(resolveBudgetCycleKey('2027-01-14T00:00:00+05:30', 14)).toBe('2027-01-14');
  });

  it('acknowledging an alert never marks passenger transfer as complete', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create(makeJourney('j_ack_transfer', '2026-12-17T16:00:00+05:30'));
    const acked = await repos.journeys.acknowledge(
      'j_ack_transfer',
      'WATCH',
      '2026-12-17T17:10:00+05:30'
    );
    expect(acked?.alertState.ackedLevel).toBe('WATCH');

    // Evaluating after Train A arrival still treats transfer progress as unknown (not TRANSFER_CONFIRMED)
    const sim = new SimulatedProvider();
    sim.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T17:08:19+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: '2026-12-17T18:10:00+05:30',
      fetchedAt: '2026-12-17T18:10:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    sim.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T18:26:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T18:10:00+05:30',
      fetchedAt: '2026-12-17T18:10:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });

    await runMonitorTick(
      { scheduledAt: '2026-12-17T18:12:27+05:30' },
      {
        repos,
        coordinator: new SnapshotCoordinator(repos.snapshots, sim),
        notificationSink: new FakeSink(),
        nowIso: () => '2026-12-17T18:12:27+05:30',
      }
    );

    const after = await repos.journeys.getById('j_ack_transfer');
    expect(after?.lastRisk?.transferState).toBe('ARRIVED_PROGRESS_UNKNOWN');
    expect(after?.lastRisk?.level).toBe('SAFE');
    expect(after?.lastRisk?.reasons).toContain('TRANSFER_PROGRESS_UNKNOWN');
  });

  it('rejects expired leases during slow provider calls and prevents stale worker overwrites/intents (Fix B)', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create({
      ...makeJourney('j_lease_expire', '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
    });

    // Advance simulated clock past lease duration (45s) while provider call executes!
    let tickClockMs = Date.parse('2026-12-17T16:05:00+05:30');
    const sim = setupSimProvider(40);
    const slowProvider = {
      label: 'SIMULATED' as const,
      name: 'slow-sim',
      async getSnapshot(train: string, date: string, ts: string) {
        if (train === '12367') {
          tickClockMs += 60_000; // Exceeds 45s lease!
        }
        return sim.getSnapshot(train, date, ts);
      },
    };

    const sink = new FakeSink();
    const res = await runMonitorTick(
      { scheduledAt: '2026-12-17T16:05:00+05:30' },
      {
        repos,
        coordinator: new SnapshotCoordinator(repos.snapshots, slowProvider),
        notificationSink: sink,
        leaseDurationSeconds: 45,
        nowIso: () => new Date(tickClockMs).toISOString(),
      }
    );

    expect(res.failedCount).toBe(1);
    expect(res.processedCount).toBe(0);
    expect(await repos.risks.listByJourney('j_lease_expire')).toHaveLength(0);
    expect(await repos.notifications.listByJourney('j_lease_expire')).toHaveLength(0);
    expect(sink.intents).toHaveLength(0);

    // Worker 2 acquires expired lease & succeeds; stale Worker 1 cannot release or overwrite Worker 2's lease
    const acquire2 = '2026-12-17T16:06:10+05:30';
    const lease2 = await repos.journeys.claimLease(
      'j_lease_expire',
      'worker-2',
      acquire2,
      '2026-12-17T16:06:55+05:30'
    );
    expect(lease2).toBeTruthy();
    expect(await repos.journeys.releaseLease('j_lease_expire', 'stale-token-worker-1')).toBe(false);

    const lateCommit = await repos.journeys.commitTickEvaluation({
      journeyId: 'j_lease_expire',
      leaseToken: 'stale-token-worker-1',
      commitNowIso: acquire2,
      updates: {
        alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: '', reminders: 0 },
        lastRisk: {
          level: 'CRITICAL',
          reasons: [],
          dataLabel: 'SIMULATED',
          evaluatedAt: acquire2,
          stale: false,
        },
        lastCheckedAt: acquire2,
        lastProcessedTickId: 'tick_old',
        lastTickScheduledAt: acquire2,
        nextCheckAt: '2026-12-17T16:11:10+05:30',
        updatedAt: acquire2,
      },
      riskEntry: {
        journeyId: 'j_lease_expire',
        evaluatedAt: acquire2,
        tickId: 'tick_old',
        tickScheduledAt: acquire2,
        evaluation: {
          level: 'CRITICAL',
          reasons: [],
          dataLabel: 'SIMULATED',
          evaluatedAt: acquire2,
          stale: false,
        },
        decisionReason: 'STALE_OVERWRITE',
        notified: true,
      },
      riskTtlEpochSeconds: Math.floor(Date.parse(acquire2) / 1000) + 3600,
      tickId: 'tick_old',
      tickScheduledAtIso: acquire2,
      tickTtlEpochSeconds: Math.floor(Date.parse(acquire2) / 1000) + 3600,
      notificationIntent: {
        journeyId: 'j_lease_expire',
        level: 'CRITICAL',
        episode: 'ep1',
        status: 'CLAIMED',
        channel: 'DASHBOARD',
        messageText: 'stale alert',
        createdAt: acquire2,
        retryCount: 0,
      },
    });
    expect(lateCommit.committed).toBe(false);
    expect(lateCommit.reason).toBe('LEASE_LOST_OR_EXPIRED');
    expect(await repos.notifications.listByJourney('j_lease_expire')).toHaveLength(0);
    expect((await repos.journeys.getById('j_lease_expire'))?.leaseToken).toBe(lease2);
  });

  it('commits journey update even when a pre-existing notification intent already exists & enforces journey dataMode (Atomic Intent & Fix E)', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create({
      ...makeJourney('j_existing_notif', '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
    });
    await repos.journeys.create({
      ...makeJourney('j_mode_mismatch', '2026-12-17T16:00:00+05:30'),
      dataMode: 'LIVE',
    });

    // Seed pre-existing Phase 4A outbox intent for the exact same CRITICAL key
    await repos.notifications.claim({
      journeyId: 'j_existing_notif',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'already claimed earlier',
      createdAt: '2026-12-17T16:00:00+05:30',
      nextAttemptAt: '2026-12-17T10:30:00.000Z',
      retryCount: 0,
    });

    const sim = setupSimProvider(20); // CRITICAL -> attempts ESCALATION:ep_1:CRITICAL:1
    const res = await runMonitorTick(
      { scheduledAt: '2026-12-17T16:05:00+05:30' },
      {
        repos,
        coordinator: new SnapshotCoordinator(repos.snapshots, sim),
        nowIso: () => nowIso,
      }
    );
    expect(res.processedCount).toBe(2);
    const updatedSim = await repos.journeys.getById('j_existing_notif');
    expect(updatedSim?.lastRisk?.level).toBe('CRITICAL');
    expect(await repos.notifications.listByJourney('j_existing_notif')).toHaveLength(1);

    // LIVE journey evaluated by SIMULATED worker gets UNKNOWN DATA_MODE_MISMATCH without reading simulated data
    const updatedLive = await repos.journeys.getById('j_mode_mismatch');
    expect(updatedLive?.lastRisk?.level).toBe('UNKNOWN');
    expect(updatedLive?.lastRisk?.reasons).toContain('DATA_MODE_MISMATCH');
  });

  it('B7.2: emits channel-aware WATCH improvement in runMonitorTick, persists across repo reloads, and prevents duplicate-tick re-emission', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create({
      ...makeJourney('j_imp_e2e', '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
      telegramChatId: '556677',
    });

    const etaA = '2026-12-17T16:00:00+05:30';
    let currentDepGapMin = 20; // CRITICAL
    let stepUpdatedAt = '2026-12-17T16:05:00+05:30';

    const dynamicProvider = new SimulatedProvider();
    const setFrames = (updatedAt: string, gapMin: number) => {
      const etdB = new Date(Date.parse(etaA) + (gapMin + 3) * 60_000).toISOString();
      dynamicProvider.register('12367', '2026-12-17', {
        trainNumber: '12367',
        startDate: '2026-12-17',
        calls: [{ stationCode: 'PNBE', arrival: { at: etaA, provenance: 'observed' } }],
        sourceUpdatedAt: updatedAt,
        fetchedAt: updatedAt,
        label: 'SIMULATED',
        source: 'simulated',
      });
      dynamicProvider.register('20801', '2026-12-17', {
        trainNumber: '20801',
        startDate: '2026-12-17',
        calls: [{ stationCode: 'PNBE', departure: { at: etdB, provenance: 'predicted' } }],
        sourceUpdatedAt: updatedAt,
        fetchedAt: updatedAt,
        label: 'SIMULATED',
        source: 'simulated',
      });
    };

    const coord = new SnapshotCoordinator(repos.snapshots, dynamicProvider);
    const tgSent: string[] = [];
    const tgFailOnce = true;
    const tgClient: ITelegramClient = {
      async getMe() { return { id: 1, is_bot: true, username: 'test_bot' }; },
      async sendMessage(req) {
        if (tgFailOnce) throw new Error('Telegram transient failure');
        tgSent.push(req.text);
        return { message_id: tgSent.length };
      },
      async getUpdates() { return []; },
      async answerCallbackQuery() { return true; },
      async editMessageReplyMarkup() { return true; },
    };

    // Tick 1 (16:05): CRITICAL -> Dashboard SENT, Telegram FAILS
    setFrames(stepUpdatedAt, currentDepGapMin);
    const tick1 = await runMonitorTick(
      { scheduledAt: '2026-12-17T16:05:00+05:30' },
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => '2026-12-17T16:05:00+05:30', bypassSnapshotCache: true }
    );
    expect(tick1.processedCount).toBe(1);
    expect(tick1.outboxSummary?.sentCount).toBe(1); // Dashboard SENT

    // Keep Telegram failing through WATCH #1 -> WATCH #2 so Telegram NEVER received CRITICAL
    currentDepGapMin = 40;
    const due1 = (await repos.journeys.getById('j_imp_e2e'))!.nextCheckAt;
    setFrames(due1, currentDepGapMin);
    const tickWatch1 = await runMonitorTick(
      { scheduledAt: due1 },
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => due1, bypassSnapshotCache: true }
    );
    expect(tickWatch1.processedCount).toBe(1);
    expect(tickWatch1.intentsClaimedCount).toBe(0);

    const due2 = (await repos.journeys.getById('j_imp_e2e'))!.nextCheckAt;
    setFrames(due2, currentDepGapMin);
    const tickWatch2 = await runMonitorTick(
      { scheduledAt: due2 },
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => due2, bypassSnapshotCache: true }
    );
    expect(tickWatch2.processedCount).toBe(1);
    expect(tickWatch2.intentsClaimedCount).toBe(1); // Dashboard improvement intent only (Telegram ineligible)

    const dashItems = await repos.notifications.listDashboardNotifications('j_imp_e2e');
    expect(dashItems.items.map((d) => d.notificationKey)).toEqual([
      'ESCALATION:ep_1:CRITICAL:1',
      'RECOVERY:ep_1:WATCH:1',
    ]);
    expect(dashItems.items[1]!.messageText).toContain('has improved since the earlier warning');
    expect(tgSent).toHaveLength(0);

    // Duplicate logical tick replay for due2 must skip cleanly and not emit another improvement
    const afterImp = (await repos.journeys.getById('j_imp_e2e'))!;
    const dupAt = afterImp.nextCheckAt;
    const dupTick = await runMonitorTick(
      { scheduledAt: due2 }, // exact duplicate logical tick
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => dupAt, bypassSnapshotCache: true }
    );
    expect(dupTick.skippedDuplicateOrStaleCount).toBe(1);
    expect((await repos.notifications.listDashboardNotifications('j_imp_e2e')).items).toHaveLength(2);
  });

  it('B7.5: preserves persisted lastRisk and pending MISSED_ESTIMATED outbox delivery across out-of-order regression, cached ticks, and genuine fresh clearance', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create({
      ...makeJourney('j_b75_e2e', '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
    });

    const dynamicProvider = new SimulatedProvider();
    const coord1 = new SnapshotCoordinator(repos.snapshots, dynamicProvider, 300);

    // Tick 1 (16:05): Fresh MISSED_ESTIMATED (A predicted 16:20 -> nextCheckAt +5m = 16:10, B observed 16:00); defer outbox flush
    dynamicProvider.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T16:20:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:05:00+05:30',
      fetchedAt: '2026-12-17T16:05:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    dynamicProvider.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T16:00:00+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: '2026-12-17T16:05:00+05:30',
      fetchedAt: '2026-12-17T16:05:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });

    const t1 = await runMonitorTick(
      { scheduledAt: '2026-12-17T16:05:00+05:30' },
      { repos, coordinator: coord1, nowIso: () => '2026-12-17T16:05:00+05:30', bypassSnapshotCache: true, flushOutboxAfterCommit: false }
    );
    expect(t1.intentsClaimedCount).toBe(1);
    const j1 = (await repos.journeys.getById('j_b75_e2e'))!;
    expect(j1.lastRisk?.level).toBe('MISSED');
    expect(j1.alertState.missedEstimatedNotifiedInEpisode).toBe(true);

    // Tick 2 (due at nextCheckAt): Out-of-order regression from a secondary/uncached worker snapshot store
    // (Leg A advances 16:09, Leg B regresses 16:01 predicting 17:30 -> evaluate returns SAFE, isFreshUpdate=false)
    dynamicProvider.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T16:20:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:09:00+05:30',
      fetchedAt: '2026-12-17T16:10:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    dynamicProvider.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:30:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:01:00+05:30',
      fetchedAt: '2026-12-17T16:10:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    const coord2 = new SnapshotCoordinator(createInMemoryRepos().snapshots, dynamicProvider, 300);

    const t2 = await runMonitorTick(
      { scheduledAt: j1.nextCheckAt },
      { repos, coordinator: coord2, nowIso: () => j1.nextCheckAt, bypassSnapshotCache: true, flushOutboxAfterCommit: false }
    );
    expect(t2.intentsClaimedCount).toBe(0);
    const j2 = (await repos.journeys.getById('j_b75_e2e'))!;
    expect(j2.lastRisk?.level).toBe('MISSED'); // Rejected regressed SAFE evaluation must NOT overwrite lastRisk
    expect(j2.alertState.confirmedLevel).toBe('MISSED');
    expect(j2.alertState.missedEstimatedNotifiedInEpisode).toBe(true);

    // Outbox flushes after Tick 2: pending MISSED_ESTIMATED must still deliver SENT (not suppressed by stale SAFE!)
    const { runOutboxOnce } = await import('./outboxService');
    const out = await runOutboxOnce({ repos, nowIso: () => '2026-12-17T16:11:00+05:30' });
    expect(out.sentCount).toBe(1);
    expect(out.suppressedCount).toBe(0);
    expect((await repos.notifications.listDashboardNotifications('j_b75_e2e')).items.map((n) => n.notificationKey)).toEqual([
      'MISSED_ESTIMATED:ep_1:MISSED',
    ]);

    // Tick 3 (at nextCheckAt): Genuine fresh non-missed SAFE disproves estimated miss cleanly
    dynamicProvider.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T16:20:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:15:00+05:30',
      fetchedAt: '2026-12-17T16:15:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    dynamicProvider.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:30:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:15:00+05:30',
      fetchedAt: '2026-12-17T16:15:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });

    const t3 = await runMonitorTick(
      { scheduledAt: j2.nextCheckAt },
      { repos, coordinator: coord2, nowIso: () => '2026-12-17T16:15:00+05:30', bypassSnapshotCache: true }
    );
    expect(t3.intentsClaimedCount).toBe(1);
    expect(t3.outboxSummary?.sentCount).toBe(1);
    const j3 = (await repos.journeys.getById('j_b75_e2e'))!;
    expect(j3.lastRisk?.level).toBe('SAFE');
    expect(j3.alertState.missedEstimatedNotifiedInEpisode).toBe(false);
    expect(j3.alertState.episodeActive).toBe(false);
    const allDash = (await repos.notifications.listDashboardNotifications('j_b75_e2e')).items;
    expect(allDash.map((d) => d.alertKind)).toEqual(['MISSED_ESTIMATED', 'ESTIMATED_MISSED_CLEARED']);
  });

  it('B7.5: blocks cached MISSED_ESTIMATED in monitorService and preserves lastRisk, episode state, and restart duplicate protection', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create({
      ...makeJourney('j_b75_est_cached', '2026-12-17T16:00:00+05:30'),
      dataMode: 'SIMULATED',
    });

    const dynamicProvider = new SimulatedProvider();
    const coord1 = new SnapshotCoordinator(repos.snapshots, dynamicProvider, 300);

    // Tick 1 (16:05): Fresh CRITICAL (both predicted)
    dynamicProvider.register('12367', '2026-12-17', {
      trainNumber: '12367',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', arrival: { at: '2026-12-17T16:40:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:05:00+05:30',
      fetchedAt: '2026-12-17T16:05:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    dynamicProvider.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T16:45:00+05:30', provenance: 'predicted' } }],
      sourceUpdatedAt: '2026-12-17T16:05:00+05:30',
      fetchedAt: '2026-12-17T16:05:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });

    await runMonitorTick(
      { scheduledAt: '2026-12-17T16:05:00+05:30' },
      { repos, coordinator: coord1, nowIso: () => '2026-12-17T16:05:00+05:30', bypassSnapshotCache: true }
    );
    const j1 = (await repos.journeys.getById('j_b75_est_cached'))!;
    expect(j1.lastRisk?.level).toBe('CRITICAL');
    expect(j1.alertState.confirmedLevel).toBe('CRITICAL');

    // Tick 2 (due at nextCheckAt): Uncached/secondary snapshot store serves B observed departure with UNCHANGED sourceUpdatedAt (16:05 -> isFreshUpdate=false)
    dynamicProvider.register('20801', '2026-12-17', {
      trainNumber: '20801',
      startDate: '2026-12-17',
      calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T16:08:00+05:30', provenance: 'observed' } }],
      sourceUpdatedAt: '2026-12-17T16:05:00+05:30',
      fetchedAt: '2026-12-17T16:10:00+05:30',
      label: 'SIMULATED',
      source: 'simulated',
    });
    const coord2 = new SnapshotCoordinator(createInMemoryRepos().snapshots, dynamicProvider, 300);

    const t2 = await runMonitorTick(
      { scheduledAt: j1.nextCheckAt },
      { repos, coordinator: coord2, nowIso: () => '2026-12-17T16:10:00+05:30', bypassSnapshotCache: true }
    );
    expect(t2.intentsClaimedCount).toBe(0);
    const j2 = (await repos.journeys.getById('j_b75_est_cached'))!;
    expect(j2.lastRisk?.level).toBe('CRITICAL'); // Rejected cached MISSED_ESTIMATED does NOT overwrite CRITICAL lastRisk
    expect(j2.alertState.confirmedLevel).toBe('CRITICAL');
    expect(j2.alertState.missedEstimatedNotifiedInEpisode).toBe(false);
    expect((await repos.notifications.listDashboardNotifications('j_b75_est_cached')).items).toHaveLength(1);

    // Duplicate logical tick replay on fresh coordinator simulates restart
    const restartCoord = new SnapshotCoordinator(repos.snapshots, dynamicProvider, 300);
    const dup = await runMonitorTick(
      { scheduledAt: j1.nextCheckAt },
      { repos, coordinator: restartCoord, nowIso: () => j2.nextCheckAt }
    );
    expect(dup.skippedDuplicateOrStaleCount).toBe(1);
    expect((await repos.notifications.listDashboardNotifications('j_b75_est_cached')).items).toHaveLength(1);
  });

  it('B7.6: tags rejected evaluations with assessmentDisposition=REJECTED in RISK# and keeps accepted outcomes ACCEPTED', async () => {
    const repos = createInMemoryRepos();
    await repos.journeys.create({
      ...makeJourney('j_b76_disp', '2026-12-17T18:00:00+05:30'),
      dataMode: 'LIVE',
    });

    let nowClock = '2026-12-17T18:08:00+05:30';
    let currentSnaps: Record<string, TrainSnapshot> = {
      '12367': {
        trainNumber: '12367',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: '2026-12-17T18:07:30+05:30',
        fetchedAt: '2026-12-17T18:07:30+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-17T17:00:00+05:30',
            arrival: { at: '2026-12-17T18:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        trainNumber: '20801',
        startDate: '2026-12-17',
        label: 'LIVE',
        source: 'railradar',
        sourceUpdatedAt: '2026-12-17T18:07:30+05:30',
        fetchedAt: '2026-12-17T18:07:30+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T17:50:00+05:30',
            departure: { at: '2026-12-17T18:07:00+05:30', provenance: 'observed' },
          },
        ],
      },
    };
    const coord = {
      providerLabel: 'LIVE' as const,
      async getOrFetch(opts: { trainNumber: string }) {
        const snapshot = currentSnaps[opts.trainNumber]!;
        await repos.snapshots.put(snapshot, Math.floor(Date.parse(nowClock) / 1000) + 300);
        return { snapshot, origin: 'live' as const };
      },
    };

    // 1. Accepted MISSED_ESTIMATED
    await runMonitorTick(
      { scheduledAt: nowClock },
      { repos, coordinator: coord as unknown as SnapshotCoordinator, nowIso: () => nowClock }
    );
    const j1 = (await repos.journeys.getById('j_b76_disp'))!;
    expect(j1.lastRisk?.level).toBe('MISSED');
    expect(j1.lastRisk?.evaluatedAt).toBe('2026-12-17T18:08:00+05:30');

    // 2. Cached/older SAFE rejected -> lastRisk preserved at 18:08 MISSED, RISK# tagged REJECTED
    nowClock = j1.nextCheckAt;
    currentSnaps = {
      '12367': {
        ...currentSnaps['12367']!,
        sourceUpdatedAt: '2026-12-17T18:06:00+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-17T17:00:00+05:30',
            arrival: { at: '2026-12-17T18:15:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        ...currentSnaps['20801']!,
        sourceUpdatedAt: '2026-12-17T18:06:00+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T17:50:00+05:30',
            departure: { at: '2026-12-17T19:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
    };
    await runMonitorTick(
      { scheduledAt: nowClock },
      { repos, coordinator: coord as unknown as SnapshotCoordinator, nowIso: () => nowClock }
    );
    const j2 = (await repos.journeys.getById('j_b76_disp'))!;
    expect(j2.lastRisk?.level).toBe('MISSED');
    expect(j2.lastRisk?.evaluatedAt).toBe('2026-12-17T18:08:00+05:30');
    expect(j2.lastCheckedAt).toBe(nowClock);

    // 3. Newer fresh SAFE clearance accepted -> ESTIMATED_MISSED_CLEARED tagged ACCEPTED
    nowClock = j2.nextCheckAt;
    currentSnaps = {
      '12367': {
        ...currentSnaps['12367']!,
        sourceUpdatedAt: '2026-12-17T18:15:00+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledArrival: '2026-12-17T17:00:00+05:30',
            arrival: { at: '2026-12-17T18:20:00+05:30', provenance: 'predicted' },
          },
        ],
      },
      '20801': {
        ...currentSnaps['20801']!,
        sourceUpdatedAt: '2026-12-17T18:15:00+05:30',
        calls: [
          {
            stationCode: 'PNBE',
            scheduledDeparture: '2026-12-17T17:50:00+05:30',
            departure: { at: '2026-12-17T19:30:00+05:30', provenance: 'predicted' },
          },
        ],
      },
    };
    await runMonitorTick(
      { scheduledAt: nowClock },
      { repos, coordinator: coord as unknown as SnapshotCoordinator, nowIso: () => nowClock }
    );
    const rawAudit = await repos.risks.listByJourney(
      'j_b76_disp',
      50,
      Math.floor(Date.parse(nowClock) / 1000)
    );
    expect(rawAudit.map((r) => [r.evaluation.level, r.decisionReason, r.assessmentDisposition])).toEqual([
      ['MISSED', 'MISSED_ESTIMATED_IMMEDIATE', 'ACCEPTED'],
      ['SAFE', 'CACHED_READ_NO_CLEARANCE', 'REJECTED'],
      ['SAFE', 'ESTIMATED_MISSED_DISPROVED_BY_FRESH_DATA', 'ACCEPTED'],
    ]);
  });
});
