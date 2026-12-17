import { describe, expect, it } from 'vitest';
import { validatePurgeConfig } from '../../scripts/purge-local-queue';
import { decide } from '../../shared/engine';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { FakeOutboxSink } from './notificationSink';
import { runMonitorTick } from './monitorService';
import { evaluateSuppressionReason, runOutboxOnce } from './outboxService';
import { ScenarioProvider, SnapshotCoordinator } from './snapshotProviders';
import { TelegramApiError, type ITelegramClient } from './telegramClient';

describe('backend/services/outboxService & queue purge safety', () => {
  it('discovers pending outbox items when zero journeys are due, retries transient errors, and stops at PERMANENT_FAILED', async () => {
    const repos = createInMemoryRepos();
    const t0 = '2026-12-17T11:00:00.000Z';

    await repos.journeys.create({
      journeyId: 'j_outbox_1',
      tokenHash: 'hash',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'SIMULATED',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T23:00:00.000Z', // NOT due!
      alertState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: '',
        episodeId: 'ep_1',
        episodeSeq: 1,
        episodeActive: true,
        escalationSeq: 1,
        reminders: 0,
      },
      createdAt: t0,
      updatedAt: t0,
    });

    await repos.notifications.claim({
      journeyId: 'j_outbox_1',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Critical alert',
      createdAt: t0,
      nextAttemptAt: t0,
      retryCount: 0,
      maxAttempts: 2,
    });

    let now = '2026-12-17T11:00:00.000Z';
    const sink = new FakeOutboxSink({ alsoWriteDashboardRepo: repos.notifications });
    sink.failNext(2, 'Simulated outage');

    // Attempt 1 fails -> status FAILED, nextAttemptAt = +10s
    const r1 = await runOutboxOnce({
      repos,
      sink,
      nowIso: () => now,
      backoffSeconds: [10, 30],
    });
    expect(r1.claimedCount).toBe(1);
    expect(r1.failedRetryableCount).toBe(1);

    // Before backoff expires -> not polled again
    now = '2026-12-17T11:00:05.000Z';
    const rBefore = await runOutboxOnce({
      repos,
      sink,
      nowIso: () => now,
      backoffSeconds: [10, 30],
    });
    expect(rBefore.scannedCount).toBe(0);

    // Attempt 2 reaches maxAttempts (2) -> PERMANENT_FAILED
    now = '2026-12-17T11:00:10.000Z';
    const r2 = await runOutboxOnce({
      repos,
      sink,
      nowIso: () => now,
      backoffSeconds: [10, 30],
    });
    expect(r2.permanentFailedCount).toBe(1);

    const list = await repos.notifications.listByJourney('j_outbox_1');
    expect(list[0]?.status).toBe('PERMANENT_FAILED');
    expect(list[0]?.retryCount).toBe(2);
  });

  it('recovers from monitor crash before outbox flush and protects ACK race via expectedAckVersion retry', async () => {
    const repos = createInMemoryRepos();
    const simNow = '2026-12-17T16:50:00+05:30';

    await repos.journeys.create({
      journeyId: 'j_ack_race',
      tokenHash: 'hash',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'SIMULATED',
      status: 'ACTIVE',
      nextCheckAt: simNow,
      alertState: {
        confirmedLevel: 'UNKNOWN',
        pendingCount: 0,
        lastFreshKey: '',
        reminders: 0,
      },
      createdAt: simNow,
      updatedAt: simNow,
    });

    const provider = new ScenarioProvider([
      {
        simulatedNowIso: simNow,
        snapshots: {
          '12367#2026-12-17': {
            trainNumber: '12367',
            startDate: '2026-12-17',
            calls: [
              {
                stationCode: 'PNBE',
                scheduledArrival: '2026-12-17T16:40:00+05:30',
                arrival: { at: simNow, provenance: 'observed' },
              },
            ],
            sourceUpdatedAt: simNow,
            fetchedAt: simNow,
            label: 'SIMULATED',
            source: 'simulated',
          },
          '20801#2026-12-17': {
            trainNumber: '20801',
            startDate: '2026-12-17',
            calls: [
              {
                stationCode: 'PNBE',
                scheduledDeparture: '2026-12-17T17:10:00+05:30',
                departure: { at: '2026-12-17T17:10:00+05:30', provenance: 'predicted' },
              },
            ],
            sourceUpdatedAt: simNow,
            fetchedAt: simNow,
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
    ]);

    // 1. Simulate ACK landing concurrently during evaluation BEFORE commit!
    let injectedAck = false;
    const origCommit = repos.journeys.commitTickEvaluation.bind(repos.journeys);
    repos.journeys.commitTickEvaluation = async (params) => {
      if (!injectedAck) {
        injectedAck = true;
        await repos.ack.putAck({
          journeyId: 'j_ack_race',
          ackedLevel: 'CRITICAL',
          ackedEpisodeId: 'ep_1',
          ackedAtIso: simNow,
        });
      }
      return origCommit(params);
    };

    const tickRes = await runMonitorTick(
      { scheduledAt: simNow },
      {
        repos,
        coordinator: new SnapshotCoordinator(repos.snapshots, provider),
        nowIso: () => simNow,
        flushOutboxAfterCommit: false,
      }
    );
    // Retried on ACK_VERSION_CONFLICT, re-evaluated decide(), and suppressed intent cleanly!
    expect(tickRes.processedCount).toBe(1);
    expect(tickRes.intentsClaimedCount).toBe(0);
    expect(await repos.notifications.listByJourney('j_ack_race')).toHaveLength(0);

    // 2. Also verify standalone crash recovery: commit PENDING intent with flush=false, then recover via runOutboxOnce
    await repos.notifications.claim({
      journeyId: 'j_ack_race',
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      episode: 'ep_1',
      notificationKey: 'MISSED_CONFIRMED:ep_1:MISSED',
      schemaVersion: 2,
      alertKind: 'MISSED_CONFIRMED',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Missed confirmed bypasses ACK',
      createdAt: simNow,
      nextAttemptAt: '2026-12-17T11:20:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });
    const outboxRes = await runOutboxOnce({
      repos,
      nowIso: () => '2026-12-17T11:20:00.000Z',
    });
    expect(outboxRes.sentCount).toBe(1);
    expect((await repos.notifications.listDashboardNotifications('j_ack_race')).items).toHaveLength(1);
  });

  it('prevents active CLAIMED starvation and recovers expired claims without losing newer worker results', async () => {
    const repos = createInMemoryRepos();
    const baseUtc = '2026-12-17T12:00:00.000Z';

    await repos.journeys.create({
      journeyId: 'j_starve',
      tokenHash: 'hash',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'SIMULATED',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T23:00:00.000Z',
      alertState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: '',
        episodeId: 'ep_1',
        episodeSeq: 1,
        episodeActive: true,
        escalationSeq: 2,
        reminders: 0,
      },
      createdAt: baseUtc,
      updatedAt: baseUtc,
    });

    await repos.notifications.claim({
      journeyId: 'j_starve',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Claimed by worker 1',
      createdAt: baseUtc,
      nextAttemptAt: baseUtc,
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claim({
      journeyId: 'j_starve',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'REMINDER:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'REMINDER',
      reminderNumber: 1,
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Pending reminder must not starve',
      createdAt: '2026-12-17T12:00:01.000Z',
      nextAttemptAt: '2026-12-17T12:00:01.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });

    // Claim #1 with 30s lease
    const claimed = await repos.notifications.claimOutboxForDelivery({
      journeyId: 'j_starve',
      outboxKey: 'ESCALATION:ep_1:CRITICAL:1',
      claimToken: 'worker-1-token',
      nowUtcIso: '2026-12-17T12:00:05.000Z',
      claimExpiresAtUtc: '2026-12-17T12:00:35.000Z',
    });
    expect(claimed).toBe(true);

    // At 12:00:10, limited pageSize=1 returns the waiting REMINDER, not the actively claimed item!
    const page = await repos.notifications.listPendingOutboxPage('2026-12-17T12:00:10.000Z', 1);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.notificationKey).toBe('REMINDER:ep_1:CRITICAL:1');

    // After 12:00:35 expiry, worker 2 can recover expired claim #1 and worker 1's stale complete returns false
    const recovered = await repos.notifications.claimOutboxForDelivery({
      journeyId: 'j_starve',
      outboxKey: 'ESCALATION:ep_1:CRITICAL:1',
      claimToken: 'worker-2-token',
      nowUtcIso: '2026-12-17T12:00:40.000Z',
      claimExpiresAtUtc: '2026-12-17T12:01:10.000Z',
    });
    expect(recovered).toBe(true);

    const staleWorker1Complete = await repos.notifications.completeOutboxDelivery({
      journeyId: 'j_starve',
      outboxKey: 'ESCALATION:ep_1:CRITICAL:1',
      claimToken: 'worker-1-token',
      nowUtcIso: '2026-12-17T12:00:41.000Z',
      outcome: 'SENT',
    });
    expect(staleWorker1Complete).toBe(false);
  });

  it('strictly validates queue:purge safety guards without running any SQS call', () => {
    expect(() =>
      validatePurgeConfig({
        argv: [],
        env: { FOGMODE_PROFILE: 'aws-local', SQS_ENDPOINT: 'http://127.0.0.1:4566' },
      })
    ).toThrow(/--yes/);

    expect(() =>
      validatePurgeConfig({
        argv: ['--yes'],
        env: { FOGMODE_PROFILE: 'prod', SQS_ENDPOINT: 'http://127.0.0.1:4566' },
      })
    ).toThrow(/aws-local/);

    expect(() =>
      validatePurgeConfig({
        argv: ['--yes'],
        env: {
          FOGMODE_PROFILE: 'aws-local',
          SQS_ENDPOINT: 'https://sqs.us-east-1.amazonaws.com',
        },
      })
    ).toThrow(/http:|local/i);

    expect(() =>
      validatePurgeConfig({
        argv: ['--yes'],
        env: {
          FOGMODE_PROFILE: 'aws-local',
          SQS_ENDPOINT: 'http://127.0.0.1:4566',
          SQS_QUEUE_NAME: 'fog-monitor-dlq',
        },
      })
    ).toThrow(/fog-monitor/);

    const valid = validatePurgeConfig({
      argv: ['--yes'],
      env: {
        FOGMODE_PROFILE: 'aws-local',
        SQS_ENDPOINT: 'http://127.0.0.1:4566',
      },
    });
    expect(valid.queueName).toBe('fog-monitor');
    expect(valid.queueUrl).toBe('http://127.0.0.1:4566/000000000000/fog-monitor');
  });

  it('delivers one-time UNKNOWN_NOTICE even after CRITICAL ACK in policy and outbox (Finding C)', async () => {
    const repos = createInMemoryRepos();
    const baseUtc = '2026-12-17T11:30:00.000Z';

    await repos.journeys.create({
      journeyId: 'j_unk_ack',
      tokenHash: 'hash',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'SIMULATED',
      status: 'ACTIVE',
      nextCheckAt: '2026-12-17T23:00:00.000Z',
      alertState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: '',
        episodeId: 'ep_1',
        episodeSeq: 1,
        episodeActive: true,
        unknownNoticeActive: true,
        unknownNoticeSeq: 1,
        reminders: 0,
      },
      lastRisk: {
        level: 'UNKNOWN',
        reasons: ['STALE_DATA'],
        dataLabel: 'SIMULATED',
        evaluatedAt: baseUtc,
        stale: true,
      },
      createdAt: baseUtc,
      updatedAt: baseUtc,
    });

    await repos.ack.putAck({
      journeyId: 'j_unk_ack',
      ackedLevel: 'CRITICAL',
      ackedEpisodeId: 'ep_1',
      ackedAtIso: '2026-12-17T11:25:00.000Z',
    });

    const policyDec = decide({
      previousState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: '',
        episodeId: 'ep_1',
        episodeSeq: 1,
        episodeActive: true,
        reminders: 0,
      },
      evaluation: {
        level: 'UNKNOWN',
        reasons: ['STALE_DATA'],
        dataLabel: 'SIMULATED',
        evaluatedAt: baseUtc,
        stale: true,
      },
      now: baseUtc,
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T10:00:00.000Z',
      ack: await repos.ack.get('j_unk_ack'),
    });
    expect(policyDec.shouldNotify).toBe(true);
    expect(policyDec.alertKind).toBe('UNKNOWN_NOTICE');

    await repos.notifications.claim({
      journeyId: 'j_unk_ack',
      level: 'UNKNOWN',
      episode: 'ep_1',
      notificationKey: 'UNKNOWN:ep_1:1',
      schemaVersion: 2,
      alertKind: 'UNKNOWN_NOTICE',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Status unknown notice',
      createdAt: baseUtc,
      nextAttemptAt: baseUtc,
      retryCount: 0,
      maxAttempts: 3,
    });

    const ob = await runOutboxOnce({ repos, nowIso: () => '2026-12-17T11:30:05.000Z' });
    expect(ob.sentCount).toBe(1);
    expect(ob.suppressedCount).toBe(0);
    const items = await repos.notifications.listByJourney('j_unk_ack');
    expect(items[0]?.status).toBe('SENT');
  });

  it('suppresses stale queued alerts on downgrade, UNKNOWN, recovery, renewed episode, and STOPPED_BY_USER, while preserving ESTIMATED_MISSED_CLEARED and MISSED_CONFIRMED (Finding D & Correction 2)', async () => {
    const baseUtc = '2026-12-17T12:00:00.000Z';
    const makeJourney = (overrides: Partial<Awaited<ReturnType<typeof createInMemoryRepos>>['journeys'] extends { getById(id: string): Promise<infer J> } ? NonNullable<J> : never>) => ({
      journeyId: 'j_reval',
      tokenHash: 'hash',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage' as const,
      language: 'en' as const,
      dataMode: 'SIMULATED' as const,
      status: 'ACTIVE' as const,
      nextCheckAt: baseUtc,
      alertState: {
        confirmedLevel: 'WATCH' as const,
        pendingCount: 0,
        lastFreshKey: '',
        episodeId: 'ep_1',
        episodeSeq: 1,
        episodeActive: true,
        reminders: 0,
      },
      lastRisk: {
        level: 'WATCH' as const,
        reasons: [],
        dataLabel: 'SIMULATED' as const,
        evaluatedAt: baseUtc,
        stale: false,
      },
      createdAt: baseUtc,
      updatedAt: baseUtc,
      ...overrides,
    });

    // 1. Stale CRITICAL escalation after confirmed downgrade to WATCH -> SUPPRESSED_BY_DOWNGRADE
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'CRITICAL',
          episode: 'ep_1',
          notificationKey: 'ESCALATION:ep_1:CRITICAL:2',
          alertKind: 'ESCALATION',
          status: 'PENDING',
          channel: 'DASHBOARD',
          messageText: 'Critical',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({}),
        ack: null,
      })
    ).toBe('SUPPRESSED_BY_DOWNGRADE');

    // 2. Queued REMINDER while currently UNKNOWN (even though confirmedLevel=CRITICAL) -> SUPPRESSED_WHILE_UNKNOWN
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'CRITICAL',
          episode: 'ep_1',
          notificationKey: 'REMINDER:ep_1:CRITICAL:1',
          alertKind: 'REMINDER',
          status: 'PENDING',
          channel: 'TELEGRAM',
          messageText: 'Reminder',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({
          alertState: {
            confirmedLevel: 'CRITICAL',
            pendingCount: 0,
            lastFreshKey: '',
            episodeId: 'ep_1',
            episodeSeq: 1,
            episodeActive: true,
            unknownNoticeActive: true,
            reminders: 1,
          },
          lastRisk: { level: 'UNKNOWN', reasons: ['STALE_DATA'], dataLabel: 'SIMULATED', evaluatedAt: baseUtc, stale: true },
        }),
        ack: null,
      })
    ).toBe('SUPPRESSED_WHILE_UNKNOWN');

    // 3. Stale UNKNOWN_NOTICE after recovery -> SUPPRESSED_BY_UNKNOWN_CLEARED
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'UNKNOWN',
          episode: 'ep_1',
          notificationKey: 'UNKNOWN:ep_1:1',
          alertKind: 'UNKNOWN_NOTICE',
          status: 'PENDING',
          channel: 'TELEGRAM',
          messageText: 'Unknown',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({
          alertState: {
            confirmedLevel: 'SAFE',
            pendingCount: 0,
            lastFreshKey: '',
            episodeId: 'ep_1',
            episodeSeq: 1,
            episodeActive: false,
            unknownNoticeActive: false,
            reminders: 0,
          },
          lastRisk: { level: 'SAFE', reasons: [], dataLabel: 'SIMULATED', evaluatedAt: baseUtc, stale: false },
        }),
        ack: null,
      })
    ).toBe('SUPPRESSED_BY_UNKNOWN_CLEARED');

    // 4. Stale RECOVERY after renewed escalation opened ep_2 -> SUPPRESSED_BY_RENEWED_ESCALATION
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'SAFE',
          episode: 'ep_1',
          notificationKey: 'RECOVERY:ep_1:SAFE',
          alertKind: 'RECOVERY',
          status: 'PENDING',
          channel: 'DASHBOARD',
          messageText: 'Recovered',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({
          alertState: {
            confirmedLevel: 'WATCH',
            pendingCount: 0,
            lastFreshKey: '',
            episodeId: 'ep_2',
            episodeSeq: 2,
            episodeActive: true,
            reminders: 0,
          },
        }),
        ack: null,
      })
    ).toBe('SUPPRESSED_BY_RENEWED_ESCALATION');

    // 5. STOPPED_BY_USER suppresses pending deliveries (including MISSED_CONFIRMED queued after stop)
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'MISSED',
          missedCertainty: 'CONFIRMED',
          episode: 'ep_1',
          notificationKey: 'MISSED_CONFIRMED:ep_1:MISSED',
          alertKind: 'MISSED_CONFIRMED',
          status: 'PENDING',
          channel: 'TELEGRAM',
          messageText: 'Missed',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({ status: 'STOPPED_BY_USER' }),
        ack: null,
      })
    ).toBe('SUPPRESSED_BY_TERMINAL_STATUS_STOPPED_BY_USER');

    // 6. Mandatory Correction 2: ESTIMATED_MISSED_CLEARED at WATCH/AT_RISK/CRITICAL (active episode) AND SAFE (closed) are preserved!
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'AT_RISK',
          episode: 'ep_1',
          notificationKey: 'ESTIMATED_MISSED_CLEARED:ep_1:AT_RISK:2',
          alertKind: 'ESTIMATED_MISSED_CLEARED',
          status: 'PENDING',
          channel: 'TELEGRAM',
          messageText: 'Cleared to AT_RISK',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({
          alertState: {
            confirmedLevel: 'AT_RISK',
            pendingCount: 0,
            lastFreshKey: '',
            episodeId: 'ep_1',
            episodeSeq: 1,
            episodeActive: true,
            missedEstimatedNotifiedInEpisode: false,
            reminders: 0,
          },
          lastRisk: { level: 'AT_RISK', reasons: ['AT_RISK_MARGIN_TIGHT'], dataLabel: 'SIMULATED', evaluatedAt: baseUtc, stale: false },
        }),
        ack: null,
      })
    ).toBeUndefined();

    // Obsolete ESTIMATED_MISSED_CLEARED (WATCH) suppressed if severity escalated to CRITICAL before delivery
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'WATCH',
          episode: 'ep_1',
          notificationKey: 'ESTIMATED_MISSED_CLEARED:ep_1:WATCH:2',
          alertKind: 'ESTIMATED_MISSED_CLEARED',
          status: 'PENDING',
          channel: 'TELEGRAM',
          messageText: 'Cleared to WATCH',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({
          alertState: {
            confirmedLevel: 'CRITICAL',
            pendingCount: 0,
            lastFreshKey: '',
            episodeId: 'ep_1',
            episodeSeq: 1,
            episodeActive: true,
            missedEstimatedNotifiedInEpisode: false,
            reminders: 0,
          },
          lastRisk: { level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'], dataLabel: 'SIMULATED', evaluatedAt: baseUtc, stale: false },
        }),
        ack: null,
      })
    ).toBe('SUPPRESSED_BY_SUPERSEDED_OR_CLOSED_EPISODE');

    // Legitimate MISSED_CONFIRMED still bypasses RESOLVED_MISSED_CONFIRMED self-status and CRITICAL ACK
    expect(
      evaluateSuppressionReason({
        record: {
          journeyId: 'j_reval',
          level: 'MISSED',
          missedCertainty: 'CONFIRMED',
          episode: 'ep_1',
          notificationKey: 'MISSED_CONFIRMED:ep_1:MISSED',
          alertKind: 'MISSED_CONFIRMED',
          status: 'PENDING',
          channel: 'TELEGRAM',
          messageText: 'Missed confirmed',
          createdAt: baseUtc,
          retryCount: 0,
        },
        journey: makeJourney({ status: 'RESOLVED_MISSED_CONFIRMED' }),
        ack: {
          journeyId: 'j_reval',
          ackedLevel: 'CRITICAL',
          ackedEpisodeId: 'ep_1',
          ackedAt: baseUtc,
          ackVersion: 1,
          updatedAt: baseUtc,
        },
      })
    ).toBeUndefined();
  });

  it('requires initial Telegram CRITICAL delivery before creating or sending Telegram reminders (Finding G)', async () => {
    const repos = createInMemoryRepos();
    const sentTg: string[] = [];
    let failSend = true;

    const tgClient: ITelegramClient = {
      async getMe() { return { id: 1, is_bot: true, username: 'FogModeAlertsBot' }; },
      async sendMessage(p) {
        if (failSend) {
          throw new TelegramApiError({ message: 'Temp outage', statusCode: 503, retryable: true });
        }
        sentTg.push(p.text);
        return { message_id: 200 + sentTg.length };
      },
      async getUpdates() { return []; },
      async answerCallbackQuery() { return true; },
      async editMessageReplyMarkup() { return true; },
    };

    const t0 = '2026-12-17T16:50:00+05:30';
    await repos.journeys.create({
      journeyId: 'j_chan_rem',
      tokenHash: 'hash',
      trainANumber: '12367',
      trainADate: '2026-12-17',
      trainBNumber: '20801',
      trainBDate: '2026-12-17',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 25,
      profilePreset: 'luggage',
      language: 'en',
      dataMode: 'SIMULATED',
      status: 'ACTIVE',
      telegramChatId: '55501',
      nextCheckAt: t0,
      alertState: { confirmedLevel: 'SAFE', pendingCount: 0, lastFreshKey: '', reminders: 0 },
      createdAt: t0,
      updatedAt: t0,
    });

    const provider = new ScenarioProvider([
      {
        simulatedNowIso: t0,
        snapshots: {
          '12367#2026-12-17': {
            trainNumber: '12367',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', arrival: { at: t0, provenance: 'observed' } }],
            sourceUpdatedAt: t0,
            fetchedAt: t0,
            label: 'SIMULATED',
            source: 'simulated',
          },
          '20801#2026-12-17': {
            trainNumber: '20801',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:02:00+05:30', provenance: 'predicted' } }],
            sourceUpdatedAt: t0,
            fetchedAt: t0,
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
      {
        simulatedNowIso: '2026-12-17T16:57:00+05:30',
        snapshots: {
          '12367#2026-12-17': {
            trainNumber: '12367',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', arrival: { at: t0, provenance: 'observed' } }],
            sourceUpdatedAt: '2026-12-17T16:57:00+05:30',
            fetchedAt: '2026-12-17T16:57:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
          '20801#2026-12-17': {
            trainNumber: '20801',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:02:00+05:30', provenance: 'predicted' } }],
            sourceUpdatedAt: '2026-12-17T16:57:00+05:30',
            fetchedAt: '2026-12-17T16:57:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
      {
        simulatedNowIso: '2026-12-17T17:01:00+05:30',
        snapshots: {
          '12367#2026-12-17': {
            trainNumber: '12367',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', arrival: { at: t0, provenance: 'observed' } }],
            sourceUpdatedAt: '2026-12-17T17:01:00+05:30',
            fetchedAt: '2026-12-17T17:01:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
          '20801#2026-12-17': {
            trainNumber: '20801',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:02:00+05:30', provenance: 'predicted' } }],
            sourceUpdatedAt: '2026-12-17T17:01:00+05:30',
            fetchedAt: '2026-12-17T17:01:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
    ]);

    const coord = new SnapshotCoordinator(repos.snapshots, provider, 300);

    // Tick 1 at 16:50: Dashboard CRITICAL succeeds, Telegram CRITICAL fails retryably (503)
    const tick1 = await runMonitorTick(
      { scheduledAt: t0 },
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => t0, bypassSnapshotCache: true }
    );
    expect(tick1.outboxSummary?.sentCount).toBe(1); // Dashboard only
    expect(tick1.outboxSummary?.failedRetryableCount).toBe(1); // Telegram CRITICAL FAILED

    // Even if a stray TG REMINDER record existed in outbox without prior TG CRITICAL SENT, outbox suppresses it!
    await repos.notifications.claim({
      journeyId: 'j_chan_rem',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'TG:REMINDER:ep_1:CRITICAL:manual_test',
      schemaVersion: 2,
      alertKind: 'REMINDER',
      reminderNumber: 1,
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'Premature TG reminder',
      createdAt: t0,
      nextAttemptAt: '2026-12-17T11:20:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });
    const strayCheck = await runOutboxOnce({ repos, telegramClient: tgClient, nowIso: () => '2026-12-17T11:21:00.000Z' });
    expect(strayCheck.suppressedCount).toBe(1);
    expect(sentTg).toHaveLength(0);

    // Tick 2 at 16:57 (7m after Dashboard CRITICAL): Telegram still FAILED (not delivered) -> NO Telegram reminder created!
    provider.advance();
    const t2 = '2026-12-17T16:57:00+05:30';
    // Force due at 16:57 and retry backoff not recovered yet by keeping Telegram failing
    const j2 = (await repos.journeys.getById('j_chan_rem'))!;
    const l2 = (await repos.journeys.claimLease('j_chan_rem', 't', t2, '2026-12-17T16:58:00+05:30'))!;
    await repos.journeys.updateAfterEvaluation('j_chan_rem', {
      leaseToken: l2, nowIso: t2, alertState: j2.alertState, lastRisk: j2.lastRisk!, nextCheckAt: t2, updatedAt: t2,
    });
    const tick2 = await runMonitorTick(
      { scheduledAt: t2 },
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => t2, bypassSnapshotCache: true, flushOutboxAfterCommit: false }
    );
    expect(tick2.intentsClaimedCount).toBe(0);
    expect(sentTg).toHaveLength(0);

    // Now Telegram recovers at 16:57:05 -> initial Telegram CRITICAL becomes SENT!
    failSend = false;
    const obRecover = await runOutboxOnce({ repos, telegramClient: tgClient, nowIso: () => '2026-12-17T16:57:05+05:30' });
    expect(obRecover.sentCount).toBe(1);
    expect(sentTg).toHaveLength(1); // Initial CRITICAL!

    // 7 minutes after initial Telegram CRITICAL delivered (17:04:10) -> Telegram REMINDER #1 fires cleanly!
    const t3 = '2026-12-17T17:04:10+05:30';
    provider.advance();
    const j3 = (await repos.journeys.getById('j_chan_rem'))!;
    const l3 = (await repos.journeys.claimLease('j_chan_rem', 't', t3, '2026-12-17T17:05:00+05:30'))!;
    await repos.journeys.updateAfterEvaluation('j_chan_rem', {
      leaseToken: l3, nowIso: t3, alertState: j3.alertState, lastRisk: j3.lastRisk!, nextCheckAt: t3, updatedAt: t3,
    });
    const tick3 = await runMonitorTick(
      { scheduledAt: t3 },
      { repos, coordinator: coord, telegramClient: tgClient, nowIso: () => t3, bypassSnapshotCache: true }
    );
    expect(tick3.intentsClaimedCount).toBe(1);
    expect(sentTg).toHaveLength(2);
    expect(sentTg[1]).toContain('REMINDER #1');
  });
});
