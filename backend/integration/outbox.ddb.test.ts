import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Journey } from '../../shared/types';
import { ensureFogModeTable } from '../repositories/bootstrap';
import { createDynamoClients } from '../repositories/dynamoClient';
import { createDynamoRepos } from '../repositories/dynamoRepo';
import { PollerLeaseLostError } from '../repositories/timeUtils';
import { FakeOutboxSink } from '../services/notificationSink';
import { runMonitorTick } from '../services/monitorService';
import { runOutboxOnce } from '../services/outboxService';
import { ScenarioProvider, SnapshotCoordinator } from '../services/snapshotProviders';
import type { ITelegramClient } from '../services/telegramClient';
import { pollTelegramOnce } from '../services/telegramPollerService';
import { hashJourneyToken } from '../services/authService';

const endpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://127.0.0.1:8000';
const tempTableName = `FogMode_outbox_test_${Date.now()}_${randomUUID().slice(0, 6)}`;
const { baseClient, docClient } = createDynamoClients({ endpoint });

function makeJourney(id: string, nextCheckAt = '2026-12-17T23:00:00.000Z'): Journey {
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
    dataMode: 'SIMULATED',
    status: 'ACTIVE',
    nextCheckAt,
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
    createdAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:00:00.000Z',
  };
}

describe(`DynamoDB Outbox & ACK concurrency (isolated table ${tempTableName})`, () => {
  beforeAll(async () => {
    await ensureFogModeTable(baseClient, tempTableName);
  });

  afterAll(async () => {
    await baseClient.send(new DeleteTableCommand({ TableName: tempTableName }));
  });

  it('enforces exact GSI1 outbox boundaries, pagination, active claim non-starvation, and terminal index removal', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    await repos.journeys.create(makeJourney('j_ob_bounds'));

    // Seed legacy Phase 3 CLAIMED record (schemaVersion absent -> must NEVER appear in Phase 4A GSI1 outbox)
    await repos.notifications.claim({
      journeyId: 'j_ob_bounds',
      level: 'WATCH',
      episode: '2026-12-17_WATCH',
      status: 'CLAIMED',
      channel: 'DASHBOARD',
      messageText: 'Legacy Phase 3 item',
      createdAt: '2026-12-17T10:00:00.000Z',
      retryCount: 0,
    });

    // Seed 3 Phase 4A outbox items: two due at 12:00:00Z, one future at 12:00:00.001Z
    await repos.notifications.claim({
      journeyId: 'j_ob_bounds',
      level: 'WATCH',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:WATCH:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Due 1',
      createdAt: '2026-12-17T11:59:00.000Z',
      nextAttemptAt: '2026-12-17T12:00:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claim({
      journeyId: 'j_ob_bounds',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:CRITICAL:2',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Due 2',
      createdAt: '2026-12-17T11:59:01.000Z',
      nextAttemptAt: '2026-12-17T12:00:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claim({
      journeyId: 'j_ob_bounds',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'REMINDER:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'REMINDER',
      reminderNumber: 1,
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Future 1ms later',
      createdAt: '2026-12-17T11:59:02.000Z',
      nextAttemptAt: '2026-12-17T12:00:00.001Z',
      retryCount: 0,
      maxAttempts: 3,
    });

    // Exact boundary at 12:00:00.000Z includes the two 12:00:00 items via composite `~` bound & paginates cleanly
    const p1 = await repos.notifications.listPendingOutboxPage('2026-12-17T12:00:00.000Z', 1);
    expect(p1.items).toHaveLength(1);
    expect(p1.nextCursor).toBeDefined();
    const p2 = await repos.notifications.listPendingOutboxPage(
      '2026-12-17T12:00:00.000Z',
      5,
      p1.nextCursor
    );
    expect(p2.items).toHaveLength(1);
    expect([...p1.items, ...p2.items].map((i) => i.notificationKey).sort()).toEqual([
      'ESCALATION:ep_1:CRITICAL:2',
      'ESCALATION:ep_1:WATCH:1',
    ]);

    // Active claim on item 1 moves its GSI1SK to claimExpiresAt (12:00:30Z), unblocking item 2!
    const claimed = await repos.notifications.claimOutboxForDelivery({
      journeyId: 'j_ob_bounds',
      outboxKey: 'ESCALATION:ep_1:WATCH:1',
      claimToken: 'tok-1',
      nowUtcIso: '2026-12-17T12:00:00.000Z',
      claimExpiresAtUtc: '2026-12-17T12:00:30.000Z',
    });
    expect(claimed).toBe(true);

    const headPage = await repos.notifications.listPendingOutboxPage('2026-12-17T12:00:05.000Z', 1);
    expect(headPage.items[0]?.notificationKey).toBe('ESCALATION:ep_1:CRITICAL:2');

    // Run independent outbox once at 12:01:00Z (after expired claim) -> item 1 recovered & SUPPRESSED by higher confirmed CRITICAL,
    // item 2 SENT, item 3 (reminder) DELIVERED -> zero pending items left in GSI1!
    const res = await runOutboxOnce({
      repos,
      nowIso: () => '2026-12-17T12:01:00.000Z',
    });
    expect(res.sentCount + res.suppressedCount).toBe(3);

    const emptyAfter = await repos.notifications.listPendingOutboxPage('2026-12-17T13:00:00.000Z', 10);
    expect(emptyAfter.items).toHaveLength(0);
  });

  it('prevents concurrent duplicate claims across 10 racing workers and fences stale claim completions', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    await repos.journeys.create(makeJourney('j_ob_race'));
    await repos.notifications.claim({
      journeyId: 'j_ob_race',
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'ESCALATION:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Race item',
      createdAt: '2026-12-17T12:00:00.000Z',
      nextAttemptAt: '2026-12-17T12:00:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });

    const tokens = Array.from({ length: 10 }, (_, idx) => `tok-race-${idx}`);
    const results = await Promise.all(
      tokens.map((tok) =>
        repos.notifications.claimOutboxForDelivery({
          journeyId: 'j_ob_race',
          outboxKey: 'ESCALATION:ep_1:CRITICAL:1',
          claimToken: tok,
          nowUtcIso: '2026-12-17T12:00:01.000Z',
          claimExpiresAtUtc: '2026-12-17T12:00:31.000Z',
        })
      )
    );
    expect(results.filter(Boolean)).toHaveLength(1);
    const winnerToken = tokens[results.findIndex(Boolean)]!;
    const loserToken = tokens.find((t) => t !== winnerToken)!;

    // Loser cannot complete or fail winner's claim
    expect(
      await repos.notifications.completeOutboxDelivery({
        journeyId: 'j_ob_race',
        outboxKey: 'ESCALATION:ep_1:CRITICAL:1',
        claimToken: loserToken,
        nowUtcIso: '2026-12-17T12:00:05.000Z',
        outcome: 'SENT',
      })
    ).toBe(false);

    // Winner succeeds cleanly within lease
    expect(
      await repos.notifications.completeOutboxDelivery({
        journeyId: 'j_ob_race',
        outboxKey: 'ESCALATION:ep_1:CRITICAL:1',
        claimToken: winnerToken,
        nowUtcIso: '2026-12-17T12:00:05.000Z',
        outcome: 'SENT',
      })
    ).toBe(true);
  });

  it('resolves ACK race deterministically in DynamoDB transaction & recovers pending outbox after monitor crash', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const simNow = '2026-12-17T16:50:00+05:30';
    await repos.journeys.create({
      ...makeJourney('j_ddb_ack_race', simNow),
      alertState: {
        confirmedLevel: 'UNKNOWN',
        pendingCount: 0,
        lastFreshKey: '',
        reminders: 0,
      },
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

    // Simulate ACK arriving in DynamoDB right before commitTickEvaluation executes
    let ackInjected = false;
    const origCommit = repos.journeys.commitTickEvaluation.bind(repos.journeys);
    repos.journeys.commitTickEvaluation = async (params) => {
      if (!ackInjected) {
        ackInjected = true;
        await repos.ack.putAck({
          journeyId: 'j_ddb_ack_race',
          ackedLevel: 'CRITICAL',
          ackedEpisodeId: 'ep_1',
          ackedAtIso: simNow,
        });
      }
      return origCommit(params);
    };

    const tickSummary = await runMonitorTick(
      { scheduledAt: simNow },
      {
        repos,
        coordinator: new SnapshotCoordinator(repos.snapshots, provider),
        nowIso: () => simNow,
        flushOutboxAfterCommit: false,
      }
    );
    expect(tickSummary.processedCount).toBe(1);
    expect(tickSummary.intentsClaimedCount).toBe(0);

    // Seed crash-stranded PENDING MISSED_CONFIRMED intent after closing journey, then run standalone outbox worker pass
    await repos.notifications.claim({
      journeyId: 'j_ddb_ack_race',
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      episode: 'ep_1',
      notificationKey: 'MISSED_CONFIRMED:ep_1:MISSED',
      schemaVersion: 2,
      alertKind: 'MISSED_CONFIRMED',
      status: 'PENDING',
      channel: 'DASHBOARD',
      messageText: 'Confirmed missed bypasses ACK & delivers even when journey stopped/closed',
      createdAt: simNow,
      nextAttemptAt: '2026-12-17T11:20:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });
    const sink = new FakeOutboxSink({ alsoWriteDashboardRepo: repos.notifications });
    const obSummary = await runOutboxOnce({
      repos,
      sink,
      nowIso: () => '2026-12-17T11:20:00.000Z',
    });
    expect(obSummary.sentCount).toBe(1);
    expect(sink.delivered).toHaveLength(1);
    expect(
      (await repos.notifications.listDashboardNotifications('j_ddb_ack_race')).items
    ).toHaveLength(1);
  });

  it('persists DynamoTelegramRepo binding codes atomically, recovers worker restarts, and delivers dual DASHBOARD+TELEGRAM outbox items', async () => {
    const writer = createDynamoRepos(docClient, tempTableName);
    const nowUtc = '2026-12-17T12:00:00.000Z';
    const rawCode = 'ddb-bind-secret-code-123';
    const codeHash = hashJourneyToken(rawCode);

    await writer.journeys.create({
      ...makeJourney('j_ddb_tg_1', '2026-12-17T11:55:00.000Z'),
      alertState: { confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: '', reminders: 0 },
    });
    await writer.telegram!.createBindingCode({
      codeHash,
      journeyId: 'j_ddb_tg_1',
      createdAtIso: nowUtc,
      expiresAtIso: '2026-12-17T12:15:00.000Z',
      ttlEpochSeconds: Math.floor(Date.parse(nowUtc) / 1000) + 1200,
    });

    // 5 concurrent binding consumption attempts -> exactly 1 wins!
    const attempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        writer.telegram!.consumeBindingCode({ codeHash, nowUtcIso: '2026-12-17T12:01:00.000Z' })
      )
    );
    expect(attempts.filter((a) => a.status === 'BOUND')).toHaveLength(1);
    expect(attempts.filter((a) => a.status === 'ALREADY_USED')).toHaveLength(4);

    await writer.journeys.bindTelegram('j_ddb_tg_1', '99112233', nowUtc);
    await writer.telegram!.linkChatJourney('99112233', 'j_ddb_tg_1', nowUtc);
    expect(await writer.telegram!.listJourneyIdsForChat('99112233')).toEqual(['j_ddb_tg_1']);

    // Simulate worker restart with a fresh DynamoRepo instance & dual outbox commit (flush=false -> recovered by restarted outbox)
    const sentMsgs: Array<{ chatId: string; text: string }> = [];
    const mockTg: ITelegramClient = {
      async getMe() { return { id: 1, is_bot: true, username: 'FogModeAlertsBot' }; },
      async sendMessage(p) {
        sentMsgs.push({ chatId: p.chatId, text: p.text });
        return { message_id: 42 };
      },
      async getUpdates() { return []; },
      async answerCallbackQuery() { return true; },
      async editMessageReplyMarkup() { return true; },
    };

    const simNow = '2026-12-17T17:30:00+05:30';
    const provider = new ScenarioProvider([
      {
        simulatedNowIso: simNow,
        snapshots: {
          '12367#2026-12-17': {
            trainNumber: '12367',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', arrival: { at: simNow, provenance: 'observed' } }],
            sourceUpdatedAt: simNow,
            fetchedAt: simNow,
            label: 'SIMULATED',
            source: 'simulated',
          },
          '20801#2026-12-17': {
            trainNumber: '20801',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', departure: { at: '2026-12-17T17:40:00+05:30', provenance: 'predicted' } }],
            sourceUpdatedAt: simNow,
            fetchedAt: simNow,
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
    ]);

    await runMonitorTick(
      { scheduledAt: simNow },
      {
        repos: writer,
        coordinator: new SnapshotCoordinator(writer.snapshots, provider),
        nowIso: () => simNow,
        flushOutboxAfterCommit: false,
      }
    );

    const restartedReader = createDynamoRepos(docClient, tempTableName);
    const outboxAfterRestart = await runOutboxOnce({
      repos: restartedReader,
      telegramClient: mockTg,
      nowIso: () => '2026-12-17T12:00:05.000Z',
    });
    expect(outboxAfterRestart.sentCount).toBe(2); // Both DASHBOARD and TELEGRAM delivered!
    expect(sentMsgs).toHaveLength(1);
    expect(sentMsgs[0]?.chatId).toBe('99112233');

    // Poller offset persists across restarts cleanly
    await writer.telegram!.setPollOffset(501, nowUtc);
    expect(await restartedReader.telegram!.getPollOffset()).toBe(501);
    expect(await pollTelegramOnce({ repos: restartedReader, telegram: mockTg, timeoutSeconds: 0 })).toMatchObject({
      fetchedUpdates: 0,
      nextOffset: 501,
    });

    // Re-prepare invalidates active binding codes cleanly as REVOKED
    const oldHash = hashJourneyToken('ddb-revoked-code-1');
    await writer.telegram!.createBindingCode({
      codeHash: oldHash,
      journeyId: 'j_ddb_tg_1',
      createdAtIso: nowUtc,
      expiresAtIso: '2026-12-17T12:15:00.000Z',
      ttlEpochSeconds: Math.floor(Date.parse(nowUtc) / 1000) + 1200,
    });
    expect(await writer.telegram!.invalidateBindingCode(oldHash, '2026-12-17T12:02:00.000Z')).toBe(true);
    expect(
      await restartedReader.telegram!.consumeBindingCode({
        codeHash: oldHash,
        nowUtcIso: '2026-12-17T12:03:00.000Z',
      })
    ).toEqual({ status: 'REVOKED' });
  });

  it('enforces DynamoDB atomic transactional binding, durable update claims, and lease-fenced poller takeover (Phase 4B.1)', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const nowUtc = '2026-12-17T13:00:00.000Z';

    await repos.journeys.create(makeJourney('j_ddb_atomic_bind', '2026-12-17T23:00:00.000Z'));
    const codeHash = hashJourneyToken('ddb-atomic-code-1');
    await repos.telegram!.createBindingCode({
      codeHash,
      journeyId: 'j_ddb_atomic_bind',
      createdAtIso: nowUtc,
      expiresAtIso: '2026-12-17T13:15:00.000Z',
      ttlEpochSeconds: Math.floor(Date.parse(nowUtc) / 1000) + 1200,
    });

    // 5 concurrent transactional bindChatWithCode attempts across distinct chats -> 1 BOUND, 4 ALREADY_USED/CONFLICT!
    const bindAttempts = await Promise.all(
      ['chat_101', 'chat_102', 'chat_103', 'chat_104', 'chat_105'].map((cid) =>
        repos.telegram!.bindChatWithCode({
          codeHash,
          chatId: cid,
          nowUtcIso: '2026-12-17T13:01:00.000Z',
        })
      )
    );
    const winners = bindAttempts.filter((r) => r.status === 'BOUND');
    expect(winners).toHaveLength(1);
    const winnerChat =
      ['chat_101', 'chat_102', 'chat_103', 'chat_104', 'chat_105'].find(
        (cid, idx) => bindAttempts[idx]?.status === 'BOUND'
      )!;
    const loserChat = winnerChat === 'chat_101' ? 'chat_102' : 'chat_101';

    expect((await repos.journeys.getById('j_ddb_atomic_bind'))?.telegramChatId).toBe(winnerChat);
    expect(await repos.telegram!.listJourneyIdsForChat(winnerChat)).toContain('j_ddb_atomic_bind');
    expect(await repos.telegram!.listJourneyIdsForChat(loserChat)).not.toContain('j_ddb_atomic_bind');

    // Safe idempotent retry for winnerChat, hijack blocked for loserChat
    const sameRetry = await repos.telegram!.bindChatWithCode({
      codeHash,
      chatId: winnerChat,
      nowUtcIso: '2026-12-17T13:01:05.000Z',
    });
    expect(sameRetry.status).toBe('BOUND');
    if (sameRetry.status === 'BOUND') {
      expect(sameRetry.alreadyBoundToSameChat).toBe(true);
    }

    const codeHash2 = hashJourneyToken('ddb-atomic-code-2');
    await repos.telegram!.createBindingCode({
      codeHash: codeHash2,
      journeyId: 'j_ddb_atomic_bind',
      createdAtIso: nowUtc,
      expiresAtIso: '2026-12-17T13:15:00.000Z',
      ttlEpochSeconds: Math.floor(Date.parse(nowUtc) / 1000) + 1200,
    });
    const hijackRes = await repos.telegram!.bindChatWithCode({
      codeHash: codeHash2,
      chatId: loserChat,
      nowUtcIso: '2026-12-17T13:01:10.000Z',
    });
    expect(hijackRes).toEqual({ status: 'JOURNEY_ALREADY_BOUND' });

    // Single poller lease contention, expired takeover, and stale-worker fencing in DynamoDB
    expect(
      await repos.telegram!.claimPollerLease({
        ownerId: 'ddb-poller-1',
        claimToken: 'p1-tok',
        nowUtcIso: '2026-12-17T13:02:00.000Z',
        leaseExpiresAtUtc: '2026-12-17T13:02:30.000Z',
      })
    ).toBe(true);
    expect(
      await repos.telegram!.claimPollerLease({
        ownerId: 'ddb-poller-2',
        claimToken: 'p2-tok',
        nowUtcIso: '2026-12-17T13:02:10.000Z',
        leaseExpiresAtUtc: '2026-12-17T13:02:40.000Z',
      })
    ).toBe(false);

    // Worker 1 claims update 801 then crashes before completion
    expect(
      await repos.telegram!.claimUpdateForProcessing({
        updateId: 801,
        claimToken: 'upd-p1',
        nowUtcIso: '2026-12-17T13:02:10.000Z',
        claimExpiresAtUtc: '2026-12-17T13:02:25.000Z',
        ttlEpochSeconds: Math.floor(Date.parse(nowUtc) / 1000) + 3600,
        maxAttempts: 3,
      })
    ).toEqual({ status: 'CLAIMED', attempts: 1, maxAttempts: 3 });

    // At 13:02:35 lease expired -> Worker 2 takes over lease & recovers update 801
    expect(
      await repos.telegram!.claimPollerLease({
        ownerId: 'ddb-poller-2',
        claimToken: 'p2-tok',
        nowUtcIso: '2026-12-17T13:02:35.000Z',
        leaseExpiresAtUtc: '2026-12-17T13:03:05.000Z',
      })
    ).toBe(true);

    // Stale Worker 1 offset update and update completion MUST fail with PollerLeaseLostError
    await expect(
      repos.telegram!.setPollOffset(900, '2026-12-17T13:02:36.000Z', {
        ownerId: 'ddb-poller-1',
        claimToken: 'p1-tok',
        nowUtcIso: '2026-12-17T13:02:36.000Z',
      })
    ).rejects.toThrow(PollerLeaseLostError);

    await expect(
      repos.telegram!.completeUpdateProcessing({
        updateId: 801,
        claimToken: 'upd-p1',
        nowUtcIso: '2026-12-17T13:02:36.000Z',
        outcome: 'DONE',
        fencing: {
          ownerId: 'ddb-poller-1',
          claimToken: 'p1-tok',
          nowUtcIso: '2026-12-17T13:02:36.000Z',
        },
      })
    ).rejects.toThrow(PollerLeaseLostError);

    // Worker 2 reclaims expired update 801, finishes DONE, and advances offset cleanly!
    expect(
      await repos.telegram!.claimUpdateForProcessing({
        updateId: 801,
        claimToken: 'upd-p2',
        nowUtcIso: '2026-12-17T13:02:37.000Z',
        claimExpiresAtUtc: '2026-12-17T13:03:07.000Z',
        ttlEpochSeconds: Math.floor(Date.parse(nowUtc) / 1000) + 3600,
        maxAttempts: 3,
      })
    ).toEqual({ status: 'CLAIMED', attempts: 2, maxAttempts: 3 });

    expect(
      await repos.telegram!.completeUpdateProcessing({
        updateId: 801,
        claimToken: 'upd-p2',
        nowUtcIso: '2026-12-17T13:02:38.000Z',
        outcome: 'DONE',
        fencing: {
          ownerId: 'ddb-poller-2',
          claimToken: 'p2-tok',
          nowUtcIso: '2026-12-17T13:02:38.000Z',
        },
      })
    ).toBe(true);

    await repos.telegram!.setPollOffset(802, '2026-12-17T13:02:39.000Z', {
      ownerId: 'ddb-poller-2',
      claimToken: 'p2-tok',
      nowUtcIso: '2026-12-17T13:02:39.000Z',
    });
    expect(await repos.telegram!.getPollOffset()).toBe(802);
    expect(
      await repos.telegram!.releasePollerLease({
        ownerId: 'ddb-poller-2',
        claimToken: 'p2-tok',
      })
    ).toBe(true);
  });

  it('preserves DynamoDB attempts during 5+ PENDING_CONFIRMATION polls and never swallows failed terminalization writes (Phase 4B.2)', async () => {
    const repos = createDynamoRepos(docClient, tempTableName);
    const nowUtc = '2026-12-17T14:00:00.000Z';

    // 1. 5+ PENDING_CONFIRMATION cycles in real DynamoDB preserve attempts below maxAttempts=2 and complete DONE
    let ms = Date.parse(nowUtc);
    for (let i = 1; i <= 5; i++) {
      const claimTok = `pc-${i}`;
      const c = await repos.telegram!.claimUpdateForProcessing({
        updateId: 910,
        claimToken: claimTok,
        nowUtcIso: new Date(ms).toISOString(),
        claimExpiresAtUtc: new Date(ms + 30_000).toISOString(),
        ttlEpochSeconds: Math.floor(ms / 1000) + 3600,
        maxAttempts: 2,
      });
      expect(c.status).toBe('CLAIMED');
      if (c.status === 'CLAIMED') {
        expect(c.attempts).toBeLessThan(2);
      }
      ms += 2000;
      const saved = await repos.telegram!.completeUpdateProcessing({
        updateId: 910,
        claimToken: claimTok,
        nowUtcIso: new Date(ms).toISOString(),
        outcome: 'PENDING_CONFIRMATION',
        nextAttemptAtUtc: new Date(ms + 1000).toISOString(),
        pendingSinceUtc: nowUtc,
      });
      expect(saved).toBe(true);
      ms += 1500;
    }

    const finalClaim = await repos.telegram!.claimUpdateForProcessing({
      updateId: 910,
      claimToken: 'pc-final',
      nowUtcIso: new Date(ms).toISOString(),
      claimExpiresAtUtc: new Date(ms + 30_000).toISOString(),
      ttlEpochSeconds: Math.floor(ms / 1000) + 3600,
      maxAttempts: 2,
    });
    expect(finalClaim.status).toBe('CLAIMED');
    expect(
      await repos.telegram!.completeUpdateProcessing({
        updateId: 910,
        claimToken: 'pc-final',
        nowUtcIso: new Date(ms + 1000).toISOString(),
        outcome: 'DONE',
      })
    ).toBe(true);
    expect(
      await repos.telegram!.claimUpdateForProcessing({
        updateId: 910,
        claimToken: 'pc-dup',
        nowUtcIso: new Date(ms + 2000).toISOString(),
        claimExpiresAtUtc: new Date(ms + 32_000).toISOString(),
        ttlEpochSeconds: Math.floor(ms / 1000) + 3600,
        maxAttempts: 2,
      })
    ).toEqual({ status: 'ALREADY_DONE' });

    // 2. Stale claim completion returns false on update 911 (blocks offset advancement)
    await repos.telegram!.claimUpdateForProcessing({
      updateId: 911,
      claimToken: 'tok-fresh',
      nowUtcIso: '2026-12-17T14:05:00.000Z',
      claimExpiresAtUtc: '2026-12-17T14:05:30.000Z',
      ttlEpochSeconds: Math.floor(Date.parse('2026-12-17T14:05:00.000Z') / 1000) + 3600,
      maxAttempts: 1,
    });
    expect(
      await repos.telegram!.completeUpdateProcessing({
        updateId: 911,
        claimToken: 'tok-wrong',
        nowUtcIso: '2026-12-17T14:05:05.000Z',
        outcome: 'FAILED_TERMINAL',
      })
    ).toBe(false);

    // 3. Exhaust update 912 to FAILED_RETRYABLE (attempts=1, maxAttempts=1), then verify failed terminalization write NEVER lies!
    const exhaustedClaim = await repos.telegram!.claimUpdateForProcessing({
      updateId: 912,
      claimToken: 'tok-ex-1',
      nowUtcIso: '2026-12-17T14:06:00.000Z',
      claimExpiresAtUtc: '2026-12-17T14:06:10.000Z',
      ttlEpochSeconds: Math.floor(Date.parse('2026-12-17T14:06:00.000Z') / 1000) + 3600,
      maxAttempts: 1,
    });
    expect(exhaustedClaim).toEqual({ status: 'CLAIMED', attempts: 1, maxAttempts: 1 });
    // Leave in PROCESSING and let claim expire at 14:06:10 -> next claim sees crashExhausted!

    // Intercept terminalization UpdateCommand failure (InternalError) -> MUST throw, not return ALREADY_TERMINAL!
    const origSend = docClient.send.bind(docClient);
    let failTerminalUpdateCount = 0;
    const flakyDoc = {
      send: async (cmd: unknown) => {
        const name = (cmd as { constructor?: { name?: string }; input?: { ConditionExpression?: string } })?.constructor?.name;
        const cond = (cmd as { input?: { ConditionExpression?: string } })?.input?.ConditionExpression ?? '';
        if (name === 'UpdateCommand' && cond.includes('#status = :expectedStatus')) {
          failTerminalUpdateCount += 1;
          throw Object.assign(new Error('Simulated DynamoDB terminalization write failure'), {
            name: 'InternalServerError',
          });
        }
        return origSend(cmd as never);
      },
    } as unknown as typeof docClient;
    const flakyRepo = createDynamoRepos(flakyDoc, tempTableName);

    await expect(
      flakyRepo.telegram!.claimUpdateForProcessing({
        updateId: 912,
        claimToken: 'tok-ex-2',
        nowUtcIso: '2026-12-17T14:06:20.000Z',
        claimExpiresAtUtc: '2026-12-17T14:06:50.000Z',
        ttlEpochSeconds: Math.floor(Date.parse('2026-12-17T14:06:20.000Z') / 1000) + 3600,
        maxAttempts: 1,
      })
    ).rejects.toThrow(/terminalization write failure/i);
    expect(failTerminalUpdateCount).toBe(1);

    // Real conditional terminalization succeeds and returns ALREADY_TERMINAL only after durable write!
    expect(
      await repos.telegram!.claimUpdateForProcessing({
        updateId: 912,
        claimToken: 'tok-ex-3',
        nowUtcIso: '2026-12-17T14:06:25.000Z',
        claimExpiresAtUtc: '2026-12-17T14:06:55.000Z',
        ttlEpochSeconds: Math.floor(Date.parse('2026-12-17T14:06:25.000Z') / 1000) + 3600,
        maxAttempts: 1,
      })
    ).toEqual({ status: 'ALREADY_TERMINAL' });
  });
});
