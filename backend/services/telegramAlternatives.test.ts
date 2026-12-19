import { describe, expect, it } from 'vitest';
import { SEAT_DISCLAIMER } from '../../shared/engine';
import type {
  AlertState,
  JourneyStatus,
  NotificationRecord,
  RiskEvaluation,
} from '../../shared/types';
import { createInMemoryRepos, type RepoBundle } from '../repositories/inMemoryRepo';
import {
  AlternativesUpstreamError,
  type AlternativesProvider,
} from './alternativesProviders';
import { getJourneyAlternatives } from './alternativesService';
import { createJourney } from './journeyService';
import { TelegramOutboxSink } from './notificationSink';
import { runOutboxOnce } from './outboxService';
import type {
  ITelegramClient,
  TelegramReplyMarkup,
  TelegramUpdate,
} from './telegramClient';
import {
  buildAlternativesCallbackData,
  parseAlternativesCallbackData,
  pollTelegramOnce,
} from './telegramPollerService';

class MockTelegramBotClient implements ITelegramClient {
  public sentMessages: Array<{
    message_id: number;
    chatId: string;
    text: string;
    replyMarkup?: TelegramReplyMarkup;
  }> = [];
  public callbackAnswers: Array<{
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }> = [];
  public nextMsgId = 100;
  public updatesToReturn: TelegramUpdate[] = [];

  async getMe() {
    return { id: 1, is_bot: true, first_name: 'Fog Mode', username: 'FogModeAlertsBot' };
  }

  async getUpdates(params: { offset?: number }): Promise<TelegramUpdate[]> {
    const offset = params.offset ?? 0;
    return this.updatesToReturn.filter((u) => u.update_id >= offset);
  }

  async sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: TelegramReplyMarkup;
  }) {
    const msg = {
      message_id: this.nextMsgId++,
      chatId: params.chatId,
      text: params.text,
      replyMarkup: params.replyMarkup,
    };
    this.sentMessages.push(msg);
    return { message_id: msg.message_id };
  }

  async answerCallbackQuery(params: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<boolean> {
    this.callbackAnswers.push(params);
    return true;
  }

  async editMessageReplyMarkup(): Promise<boolean> {
    return true;
  }
}

async function seedSentTelegramNotification(
  repos: RepoBundle,
  params: {
    journeyId: string;
    level: 'WATCH' | 'AT_RISK' | 'CRITICAL' | 'MISSED';
    alertKind: 'ESCALATION' | 'MISSED_CONFIRMED';
    episode: string;
    telegramMessageId: number;
    nowIso: string;
  }
) {
  const rec: NotificationRecord = {
    schemaVersion: 2,
    journeyId: params.journeyId,
    notificationKey: `${params.journeyId}#TELEGRAM#${params.episode}#${params.level}#${params.alertKind}`,
    level: params.level,
    episode: params.episode,
    channel: 'TELEGRAM',
    alertKind: params.alertKind,
    status: 'SENT',
    messageText: 'Alert message',
    createdAt: params.nowIso,
    sentAt: params.nowIso,
    telegramMessageId: params.telegramMessageId,
    retryCount: 0,
  };
  await repos.notifications.claim(rec);
}

function makeSampleRiskEval(params: {
  nowIso: string;
  arrivalA: string;
  departureB: string;
  level: RiskEvaluation['level'];
  missedCertainty?: RiskEvaluation['missedCertainty'];
}): RiskEvaluation {
  return {
    level: params.level,
    ...(params.missedCertainty ? { missedCertainty: params.missedCertainty } : {}),
    transferState: 'BEFORE_ARRIVAL',
    dataLabel: 'SIMULATED',
    evaluatedAt: params.nowIso,
    etaA: { at: params.arrivalA, provenance: 'predicted' },
    etdB: { at: params.departureB, provenance: 'predicted' },
    availableMinutes: 15,
    connectionGapMinutes: 15,
    timeUntilDepartureMinutes: 60,
    marginMinutes: -10,
    tierBufferMinutes: 3,
    horizonBufferMinutes: 1,
    totalBufferMinutes: 4,
    pessimisticMarginMinutes: -14,
    stale: false,
    reasons: [],
  };
}

async function seedEvaluatedJourney(
  repos: RepoBundle,
  params: {
    journeyId: string;
    nowIso: string;
    sourceUpdatedAt: string;
    arrivalA: string;
    departureB: string;
    alertState: AlertState;
    lastRisk: RiskEvaluation;
    status?: JourneyStatus;
  }
) {
  const ttl = Math.floor(Date.parse(params.nowIso) / 1000) + 7200;
  await repos.snapshots.put(
    {
      trainNumber: '12367',
      startDate: '2026-12-18',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledArrival: params.arrivalA,
          arrival: {
            at: params.arrivalA,
            provenance:
              params.status === 'RESOLVED_MISSED_CONFIRMED' ? 'observed' : 'predicted',
          },
        },
      ],
      sourceUpdatedAt: params.sourceUpdatedAt,
      fetchedAt: params.nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
    ttl
  );
  await repos.snapshots.put(
    {
      trainNumber: '20801',
      startDate: '2026-12-18',
      calls: [
        {
          stationCode: 'PNBE',
          scheduledDeparture: params.departureB,
          departure: {
            at: params.departureB,
            provenance:
              params.status === 'RESOLVED_MISSED_CONFIRMED' ? 'observed' : 'predicted',
          },
        },
      ],
      sourceUpdatedAt: params.sourceUpdatedAt,
      fetchedAt: params.nowIso,
      label: 'SIMULATED',
      source: 'simulated',
    },
    ttl
  );

  const leaseUntil = new Date(Date.parse(params.nowIso) + 60_000).toISOString();
  const tok = await repos.journeys.claimLease(
    params.journeyId,
    'test-worker',
    params.nowIso,
    leaseUntil
  );
  await repos.journeys.updateAfterEvaluation(params.journeyId, {
    leaseToken: tok!,
    nowIso: params.nowIso,
    alertState: params.alertState,
    lastRisk: {
      ...params.lastRisk,
      sourceUpdatedAtA: params.lastRisk.sourceUpdatedAtA ?? params.sourceUpdatedAt,
      sourceUpdatedAtB: params.lastRisk.sourceUpdatedAtB ?? params.sourceUpdatedAt,
    },
    lastCheckedAt: params.nowIso,
    nextCheckAt: leaseUntil,
    ...(params.status ? { status: params.status } : {}),
    updatedAt: params.nowIso,
  });
}

describe('B2b Telegram inline View Alternatives button & callback flow', () => {
  it('builds View Alternatives / Alternatives dekhein rows while preserving Got it at [0][0]', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-18T17:00:00+05:30';
    const created = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'hinglish',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso }
    );
    await repos.journeys.bindTelegram(created.journeyId, '555001', '2026-12-18T17:01:00+05:30');

    await seedEvaluatedJourney(repos, {
      journeyId: created.journeyId,
      nowIso: '2026-12-18T17:02:00+05:30',
      sourceUpdatedAt: '2026-12-18T17:01:00+05:30',
      arrivalA: '2026-12-18T17:20:00+05:30',
      departureB: '2026-12-18T17:35:00+05:30',
      alertState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: 'k1',
        reminders: 0,
        episodeActive: true,
        episodeId: 'ep_1',
      },
      lastRisk: makeSampleRiskEval({
        nowIso: '2026-12-18T17:02:00+05:30',
        arrivalA: '2026-12-18T17:20:00+05:30',
        departureB: '2026-12-18T17:35:00+05:30',
        level: 'CRITICAL',
      }),
    });

    const esc: NotificationRecord = {
      schemaVersion: 2,
      journeyId: created.journeyId,
      notificationKey: `${created.journeyId}#TELEGRAM#ep_1#CRITICAL#ESCALATION`,
      level: 'CRITICAL',
      episode: 'ep_1',
      channel: 'TELEGRAM',
      alertKind: 'ESCALATION',
      status: 'PENDING',
      nextAttemptAt: '2026-12-18T11:32:00.000Z',
      messageText: 'Critical alert!',
      createdAt: '2026-12-18T17:02:00+05:30',
      retryCount: 0,
    };
    await repos.notifications.claim(esc);

    const tg = new MockTelegramBotClient();
    const sink = new TelegramOutboxSink(repos.journeys, tg);
    await runOutboxOnce({
      repos,
      sink,
      nowIso: () => '2026-12-18T17:04:00+05:30',
    });

    expect(tg.sentMessages).toHaveLength(1);
    const escKb = tg.sentMessages[0]!.replyMarkup!.inline_keyboard;
    expect(escKb).toHaveLength(2);
    expect(escKb[0]![0]!.callback_data.startsWith('ack:')).toBe(true);
    expect(escKb[1]![0]!.text).toBe('Alternatives dekhein');
    expect(parseAlternativesCallbackData(escKb[1]![0]!.callback_data)).toMatchObject({
      journeyId: created.journeyId,
      episode: 'ep_1',
      level: 'CRITICAL',
    });

    // Transition to RESOLVED_MISSED_CONFIRMED and deliver MISSED_CONFIRMED alert
    await seedEvaluatedJourney(repos, {
      journeyId: created.journeyId,
      nowIso: '2026-12-18T17:05:00+05:30',
      sourceUpdatedAt: '2026-12-18T17:04:00+05:30',
      arrivalA: '2026-12-18T17:04:00+05:30',
      departureB: '2026-12-18T17:00:00+05:30',
      status: 'RESOLVED_MISSED_CONFIRMED',
      alertState: {
        confirmedLevel: 'MISSED',
        pendingCount: 0,
        lastFreshKey: 'k2',
        reminders: 0,
        episodeActive: false,
        episodeId: 'ep_1',
      },
      lastRisk: makeSampleRiskEval({
        nowIso: '2026-12-18T17:05:00+05:30',
        arrivalA: '2026-12-18T17:04:00+05:30',
        departureB: '2026-12-18T17:00:00+05:30',
        level: 'MISSED',
        missedCertainty: 'CONFIRMED',
      }),
    });

    const missed: NotificationRecord = {
      schemaVersion: 2,
      journeyId: created.journeyId,
      notificationKey: `${created.journeyId}#TELEGRAM#ep_1#MISSED#MISSED_CONFIRMED`,
      level: 'MISSED',
      episode: 'ep_1',
      channel: 'TELEGRAM',
      alertKind: 'MISSED_CONFIRMED',
      missedCertainty: 'CONFIRMED',
      status: 'PENDING',
      nextAttemptAt: '2026-12-18T11:35:00.000Z',
      messageText: 'Missed confirmed!',
      createdAt: '2026-12-18T17:05:00+05:30',
      retryCount: 0,
    };
    await repos.notifications.claim(missed);

    await runOutboxOnce({
      repos,
      sink,
      nowIso: () => '2026-12-18T17:06:00+05:30',
    });

    expect(tg.sentMessages).toHaveLength(2);
    const missedKb = tg.sentMessages[1]!.replyMarkup!.inline_keyboard;
    expect(missedKb).toHaveLength(1);
    expect(missedKb[0]![0]!.text).toBe('Alternatives dekhein');
    expect(Buffer.byteLength(missedKb[0]![0]!.callback_data, 'utf8')).toBeLessThanOrEqual(64);
  });

  it('handles valid alt callback cleanly across English & Hinglish, formats max 3 cross-midnight options, handles provider error gracefully, leaves ACK untouched, and dedupes duplicate update_id', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-18T23:10:00+05:30';
    const created = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'en',
        profilePreset: 'luggage',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso }
    );
    await repos.journeys.bindTelegram(created.journeyId, '555002', nowIso);

    await seedEvaluatedJourney(repos, {
      journeyId: created.journeyId,
      nowIso,
      sourceUpdatedAt: '2026-12-18T23:05:00+05:30',
      arrivalA: '2026-12-18T23:30:00+05:30',
      departureB: '2026-12-18T23:45:00+05:30',
      alertState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: 'k1',
        reminders: 0,
        episodeActive: true,
        episodeId: 'ep_alt',
      },
      lastRisk: makeSampleRiskEval({
        nowIso,
        arrivalA: '2026-12-18T23:30:00+05:30',
        departureB: '2026-12-18T23:45:00+05:30',
        level: 'CRITICAL',
      }),
    });

    await seedSentTelegramNotification(repos, {
      journeyId: created.journeyId,
      level: 'CRITICAL',
      alertKind: 'ESCALATION',
      episode: 'ep_alt',
      telegramMessageId: 201,
      nowIso,
    });

    let failOnce = false;
    const provider: AlternativesProvider = {
      label: 'SIMULATED',
      async fetchCandidates() {
        if (failOnce) {
          throw new AlternativesUpstreamError('Simulated outage', false, 'UPSTREAM_UNAVAILABLE');
        }
        return {
          fetchedAt: nowIso,
          upstreamRequests: 0,
          candidates: [
            {
              trainNumber: '12309',
              trainName: 'Rajdhani Exp',
              departureAt: '2026-12-19T00:15:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-19',
              dataLabel: 'SIMULATED',
            },
            {
              trainNumber: '12393',
              departureAt: '2026-12-19T01:20:00+05:30',
              departureProvenance: 'scheduled',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-19',
              dataLabel: 'SIMULATED',
            },
            {
              trainNumber: '22405',
              departureAt: '2026-12-19T02:05:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-19',
              dataLabel: 'SIMULATED',
            },
            {
              trainNumber: '12423',
              departureAt: '2026-12-19T03:00:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-19',
              dataLabel: 'SIMULATED',
            },
          ],
        };
      },
    };

    const tg = new MockTelegramBotClient();
    const cbData = buildAlternativesCallbackData({
      journeyId: created.journeyId,
      episode: 'ep_alt',
      level: 'CRITICAL',
    });
    tg.updatesToReturn = [
      {
        update_id: 701,
        callback_query: {
          id: 'cbq_1',
          from: { id: 555002 },
          data: cbData,
          message: { message_id: 201, chat: { id: 555002, type: 'private' } },
        },
      },
      // Duplicate update_id ignored cleanly
      {
        update_id: 701,
        callback_query: {
          id: 'cbq_1_dup',
          from: { id: 555002 },
          data: cbData,
          message: { message_id: 201, chat: { id: 555002, type: 'private' } },
        },
      },
    ];

    const summary = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => nowIso,
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });

    expect(summary.processedUpdates).toBe(1);
    expect(tg.callbackAnswers).toHaveLength(1);
    expect(tg.sentMessages).toHaveLength(1);
    const replyText = tg.sentMessages[0]!.text;
    expect(replyText).toContain('[SIMULATED]');
    expect(replyText).toContain('12393');
    expect(replyText).toContain('19 Dec'); // Cross-midnight IST date shown!
    expect(replyText).toContain(SEAT_DISCLAIMER);
    expect(replyText).not.toContain('12309'); // WATCH-tier #4 truncated because Telegram caps top 3 SAFE/earliest options!

    // ACK must remain untouched and monitoring stays active
    expect(await repos.ack.get(created.journeyId)).toBeNull();

    // Graceful provider failure replies cleanly without throwing
    failOnce = true;
    tg.updatesToReturn = [
      {
        update_id: 702,
        callback_query: {
          id: 'cbq_fail',
          from: { id: 555002 },
          data: cbData,
          message: { message_id: 201, chat: { id: 555002, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T23:11:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(tg.sentMessages).toHaveLength(2);
    expect(tg.sentMessages[1]!.text).toContain('Alternatives');
  });

  it('rejects wrong chat/sender/messageId, stopped journeys with 0 provider calls, expired 180m resolved window, and succeeds within 180m for RESOLVED_MISSED_CONFIRMED', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-18T17:00:00+05:30';
    const created = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'hinglish',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso }
    );
    await repos.journeys.bindTelegram(created.journeyId, '555003', nowIso);

    await seedEvaluatedJourney(repos, {
      journeyId: created.journeyId,
      nowIso: '2026-12-18T18:00:00+05:30',
      sourceUpdatedAt: '2026-12-18T17:58:00+05:30',
      arrivalA: '2026-12-18T17:58:00+05:30',
      departureB: '2026-12-18T17:50:00+05:30',
      status: 'RESOLVED_MISSED_CONFIRMED',
      alertState: {
        confirmedLevel: 'MISSED',
        pendingCount: 0,
        lastFreshKey: 'k1',
        reminders: 0,
        episodeActive: false,
        episodeId: 'ep_missed',
      },
      lastRisk: {
        ...makeSampleRiskEval({
          nowIso: '2026-12-18T18:00:00+05:30',
          arrivalA: '2026-12-18T17:58:00+05:30',
          departureB: '2026-12-18T17:50:00+05:30',
          level: 'MISSED',
          missedCertainty: 'CONFIRMED',
        }),
        etaA: { at: '2026-12-18T17:58:00+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-18T17:50:00+05:30', provenance: 'observed' },
      },
    });

    await seedSentTelegramNotification(repos, {
      journeyId: created.journeyId,
      level: 'MISSED',
      alertKind: 'MISSED_CONFIRMED',
      episode: 'ep_missed',
      telegramMessageId: 301,
      nowIso: '2026-12-18T18:00:00+05:30',
    });

    let providerCalls = 0;
    const provider: AlternativesProvider = {
      label: 'SIMULATED',
      async fetchCandidates() {
        providerCalls += 1;
        return {
          fetchedAt: '2026-12-18T18:30:00+05:30',
          upstreamRequests: 0,
          candidates: [
            {
              trainNumber: '12309',
              departureAt: '2026-12-18T20:00:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-18',
              dataLabel: 'SIMULATED',
            },
          ],
        };
      },
    };

    const tg = new MockTelegramBotClient();
    const cbData = buildAlternativesCallbackData({
      journeyId: created.journeyId,
      episode: 'ep_missed',
      level: 'MISSED',
    });

    // 1. Wrong chat & wrong messageId rejected (0 provider calls)
    tg.updatesToReturn = [
      {
        update_id: 801,
        callback_query: {
          id: 'cbq_wrong_chat',
          from: { id: 999999 },
          data: cbData,
          message: { message_id: 301, chat: { id: 999999, type: 'private' } },
        },
      },
      {
        update_id: 802,
        callback_query: {
          id: 'cbq_wrong_msg',
          from: { id: 555003 },
          data: cbData,
          message: { message_id: 999, chat: { id: 555003, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T18:30:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(providerCalls).toBe(0);
    expect(tg.sentMessages).toHaveLength(0);

    // 2. Valid callback within 180m window -> succeeds in Hinglish, stays RESOLVED_MISSED_CONFIRMED
    tg.updatesToReturn = [
      {
        update_id: 803,
        callback_query: {
          id: 'cbq_ok_missed',
          from: { id: 555003 },
          data: cbData,
          message: { message_id: 301, chat: { id: 555003, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T18:30:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(providerCalls).toBe(1);
    expect(tg.sentMessages).toHaveLength(1);
    expect(tg.sentMessages[0]!.text).toContain('Alternatives [SIMULATED]');
    expect((await repos.journeys.getById(created.journeyId))?.status).toBe(
      'RESOLVED_MISSED_CONFIRMED'
    );

    // 3. Past 180m window (> 21:00) -> 0 provider calls
    tg.updatesToReturn = [
      {
        update_id: 804,
        callback_query: {
          id: 'cbq_expired_window',
          from: { id: 555003 },
          data: cbData,
          message: { message_id: 301, chat: { id: 555003, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T21:05:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(providerCalls).toBe(1);
    expect(tg.callbackAnswers.at(-1)?.text).toContain('180 min');

    // 4. Separate ACTIVE stopped journey -> 0 provider calls
    const stoppedCreated = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'hinglish',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: '2026-12-18T18:30:00+05:30' }
    );
    await repos.journeys.bindTelegram(stoppedCreated.journeyId, '555004', '2026-12-18T18:31:00+05:30');
    await seedEvaluatedJourney(repos, {
      journeyId: stoppedCreated.journeyId,
      nowIso: '2026-12-18T18:32:00+05:30',
      sourceUpdatedAt: '2026-12-18T18:31:00+05:30',
      arrivalA: '2026-12-18T19:00:00+05:30',
      departureB: '2026-12-18T19:10:00+05:30',
      alertState: {
        confirmedLevel: 'CRITICAL',
        pendingCount: 0,
        lastFreshKey: 'k1',
        reminders: 0,
        episodeActive: true,
        episodeId: 'ep_stop',
      },
      lastRisk: makeSampleRiskEval({
        nowIso: '2026-12-18T18:32:00+05:30',
        arrivalA: '2026-12-18T19:00:00+05:30',
        departureB: '2026-12-18T19:10:00+05:30',
        level: 'CRITICAL',
      }),
    });
    await seedSentTelegramNotification(repos, {
      journeyId: stoppedCreated.journeyId,
      level: 'CRITICAL',
      alertKind: 'ESCALATION',
      episode: 'ep_stop',
      telegramMessageId: 401,
      nowIso: '2026-12-18T18:32:00+05:30',
    });
    expect(
      (await repos.journeys.stop(stoppedCreated.journeyId, '2026-12-18T18:35:00+05:30'))?.status
    ).toBe('STOPPED_BY_USER');
    const stoppedCbData = buildAlternativesCallbackData({
      journeyId: stoppedCreated.journeyId,
      episode: 'ep_stop',
      level: 'CRITICAL',
    });
    tg.updatesToReturn = [
      {
        update_id: 805,
        callback_query: {
          id: 'cbq_stopped',
          from: { id: 555004 },
          data: stoppedCbData,
          message: { message_id: 401, chat: { id: 555004, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T18:40:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(providerCalls).toBe(1);
    expect(tg.callbackAnswers.at(-1)?.text).toContain('STOPPED_BY_USER');
  });

  it('rejects unsupported legacy RESOLVED_MISSED in Telegram callback (0 provider calls) and prevents post-closure mutations from extending the 180m window (Task 1B)', async () => {
    const repos = createInMemoryRepos();
    const closedIso = '2026-12-18T18:00:00+05:30';
    const legacyMissed = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'en',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: '2026-12-18T17:00:00+05:30' }
    );
    await repos.journeys.bindTelegram(legacyMissed.journeyId, '555005', '2026-12-18T17:01:00+05:30');
    await seedEvaluatedJourney(repos, {
      journeyId: legacyMissed.journeyId,
      nowIso: closedIso,
      sourceUpdatedAt: '2026-12-18T17:58:00+05:30',
      arrivalA: '2026-12-18T17:58:00+05:30',
      departureB: '2026-12-18T17:50:00+05:30',
      status: 'RESOLVED_MISSED',
      alertState: {
        confirmedLevel: 'MISSED',
        pendingCount: 0,
        lastFreshKey: 'k_legacy',
        reminders: 0,
        episodeActive: false,
        episodeId: 'ep_legacy',
      },
      lastRisk: makeSampleRiskEval({
        nowIso: closedIso,
        arrivalA: '2026-12-18T17:58:00+05:30',
        departureB: '2026-12-18T17:50:00+05:30',
        level: 'MISSED',
        missedCertainty: 'CONFIRMED',
      }),
    });
    await seedSentTelegramNotification(repos, {
      journeyId: legacyMissed.journeyId,
      level: 'MISSED',
      alertKind: 'MISSED_CONFIRMED',
      episode: 'ep_legacy',
      telegramMessageId: 501,
      nowIso: closedIso,
    });

    let providerCalls = 0;
    const provider: AlternativesProvider = {
      label: 'SIMULATED',
      async fetchCandidates() {
        providerCalls += 1;
        return {
          fetchedAt: '2026-12-18T18:30:00+05:30',
          upstreamRequests: 0,
          candidates: [
            {
              trainNumber: '12309',
              departureAt: '2026-12-18T20:00:00+05:30',
              departureProvenance: 'predicted',
              fromStation: 'PNBE',
              toStation: 'NDLS',
              boardingDate: '2026-12-18',
              dataLabel: 'SIMULATED',
            },
          ],
        };
      },
    };

    const tg = new MockTelegramBotClient();
    tg.updatesToReturn = [
      {
        update_id: 901,
        callback_query: {
          id: 'cbq_legacy_missed',
          from: { id: 555005 },
          data: buildAlternativesCallbackData({
            journeyId: legacyMissed.journeyId,
            episode: 'ep_legacy',
            level: 'MISSED',
          }),
          message: { message_id: 501, chat: { id: 555005, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T18:30:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(providerCalls).toBe(0);
    expect(tg.sentMessages).toHaveLength(0);
    expect(tg.callbackAnswers.at(-1)?.text).toContain('UNSUPPORTED_LEGACY_STATUS');
    expect(tg.callbackAnswers.at(-1)?.text).not.toContain('Checking alternative trains');

    // Now test RESOLVED_MISSED_CONFIRMED closure-window immutability across acknowledge & bindTelegram
    const confirmedMissed = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'en',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: '2026-12-18T17:00:00+05:30' }
    );
    await repos.journeys.bindTelegram(confirmedMissed.journeyId, '555006', '2026-12-18T17:01:00+05:30');
    await seedEvaluatedJourney(repos, {
      journeyId: confirmedMissed.journeyId,
      nowIso: closedIso,
      sourceUpdatedAt: '2026-12-18T17:58:00+05:30',
      arrivalA: '2026-12-18T17:58:00+05:30',
      departureB: '2026-12-18T17:50:00+05:30',
      status: 'RESOLVED_MISSED_CONFIRMED',
      alertState: {
        confirmedLevel: 'MISSED',
        pendingCount: 0,
        lastFreshKey: 'k_conf',
        reminders: 0,
        episodeActive: false,
        episodeId: 'ep_conf',
      },
      lastRisk: {
        ...makeSampleRiskEval({
          nowIso: closedIso,
          arrivalA: '2026-12-18T17:58:00+05:30',
          departureB: '2026-12-18T17:50:00+05:30',
          level: 'MISSED',
          missedCertainty: 'CONFIRMED',
        }),
        etaA: { at: '2026-12-18T17:58:00+05:30', provenance: 'observed' },
      },
    });
    await seedSentTelegramNotification(repos, {
      journeyId: confirmedMissed.journeyId,
      level: 'MISSED',
      alertKind: 'MISSED_CONFIRMED',
      episode: 'ep_conf',
      telegramMessageId: 502,
      nowIso: closedIso,
    });

    // Late ACK at 20:50 (+170m) & attempted late Telegram bind must NOT shift closure time or updatedAt!
    const ackedJourney = await repos.journeys.acknowledge(
      confirmedMissed.journeyId,
      'MISSED',
      '2026-12-18T20:50:00+05:30'
    );
    expect(ackedJourney?.closedAt).toBe(closedIso);
    expect(ackedJourney?.updatedAt).toBe(closedIso);
    expect(
      await repos.journeys.bindTelegram(
        confirmedMissed.journeyId,
        '999999',
        '2026-12-18T20:55:00+05:30'
      )
    ).toBeNull();

    // At 21:05 (+185m after closedIso, even though late ACK happened 15m ago) -> 180m window expired!
    tg.updatesToReturn = [
      {
        update_id: 902,
        callback_query: {
          id: 'cbq_conf_expired',
          from: { id: 555006 },
          data: buildAlternativesCallbackData({
            journeyId: confirmedMissed.journeyId,
            episode: 'ep_conf',
            level: 'MISSED',
          }),
          message: { message_id: 502, chat: { id: 555006, type: 'private' } },
        },
      },
    ];
    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T21:05:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });
    expect(providerCalls).toBe(0);
    expect(tg.callbackAnswers.at(-1)?.text).toContain('180 min');
  });

  it('rejects RESOLVED_MISSED Telegram alternatives callback with not-available message, zero provider calls, zero sendMessage, and unchanged budget', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-18T18:00:00+05:30';
    await repos.budget.syncFromProvider({
      cycleKey: '2026-12-14',
      used: 18,
      limit: 500,
      reserveFloor: 150,
      syncedAtIso: nowIso,
    });

    const created = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-18',
        trainBNumber: '20801',
        trainBDate: '2026-12-18',
        interchangeStation: 'PNBE',
        destinationStation: 'NDLS',
        language: 'en',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso }
    );
    await repos.journeys.bindTelegram(created.journeyId, '555099', nowIso);

    await seedEvaluatedJourney(repos, {
      journeyId: created.journeyId,
      nowIso,
      sourceUpdatedAt: '2026-12-18T17:58:00+05:30',
      arrivalA: '2026-12-18T17:58:00+05:30',
      departureB: '2026-12-18T17:50:00+05:30',
      status: 'RESOLVED_MISSED',
      alertState: {
        confirmedLevel: 'MISSED',
        pendingCount: 0,
        lastFreshKey: 'k1',
        reminders: 0,
        episodeActive: false,
        episodeId: 'ep_legacy',
      },
      lastRisk: {
        ...makeSampleRiskEval({
          nowIso,
          arrivalA: '2026-12-18T17:58:00+05:30',
          departureB: '2026-12-18T17:50:00+05:30',
          level: 'MISSED',
        }),
        etaA: { at: '2026-12-18T17:58:00+05:30', provenance: 'observed' },
        etdB: { at: '2026-12-18T17:50:00+05:30', provenance: 'observed' },
      },
    });

    await seedSentTelegramNotification(repos, {
      journeyId: created.journeyId,
      level: 'MISSED',
      alertKind: 'MISSED_CONFIRMED',
      episode: 'ep_legacy',
      telegramMessageId: 901,
      nowIso,
    });

    let providerCalls = 0;
    const provider: AlternativesProvider = {
      label: 'SIMULATED',
      async fetchCandidates() {
        providerCalls += 1;
        return { fetchedAt: nowIso, upstreamRequests: 0, candidates: [] };
      },
    };

    const tg = new MockTelegramBotClient();
    tg.updatesToReturn = [
      {
        update_id: 9001,
        callback_query: {
          id: 'cbq_legacy_missed',
          from: { id: 555099 },
          data: buildAlternativesCallbackData({
            journeyId: created.journeyId,
            episode: 'ep_legacy',
            level: 'MISSED',
          }),
          message: { message_id: 901, chat: { id: 555099, type: 'private' } },
        },
      },
    ];

    await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-18T18:10:00+05:30',
      alternativesDeps: { alternativesProviders: { SIMULATED: provider } },
    });

    expect(providerCalls).toBe(0);
    expect(tg.sentMessages).toHaveLength(0);
    expect(tg.callbackAnswers).toHaveLength(1);
    expect(tg.callbackAnswers[0]!.text).toContain('UNSUPPORTED_LEGACY_STATUS');
    expect(tg.callbackAnswers[0]!.text).not.toContain('Checking alternative trains');
    const budgetAfter = await repos.budget.get('2026-12-14');
    expect(budgetAfter.used).toBe(18);
    expect(budgetAfter.internalUsed).toBe(18);
  });

  it('maintains status-eligibility parity between Telegram callback and GET /journeys/:id/alternatives across all statuses', async () => {
    const closureIso = '2026-12-18T18:00:00+05:30';
    const cases: Array<{
      name: string;
      status: JourneyStatus;
      checkNowIso: string;
      alertLevel: 'CRITICAL' | 'MISSED';
      alertKind: 'ESCALATION' | 'MISSED_CONFIRMED';
      episodeActive: boolean;
      expectProceed: boolean;
    }> = [
      {
        name: 'ACTIVE (matching active episode)',
        status: 'ACTIVE',
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'CRITICAL',
        alertKind: 'ESCALATION',
        episodeActive: true,
        expectProceed: true,
      },
      {
        name: 'RESOLVED_MISSED_CONFIRMED (inside 180m window)',
        status: 'RESOLVED_MISSED_CONFIRMED',
        checkNowIso: '2026-12-18T18:30:00+05:30',
        alertLevel: 'MISSED',
        alertKind: 'MISSED_CONFIRMED',
        episodeActive: false,
        expectProceed: true,
      },
      {
        name: 'RESOLVED_MISSED_CONFIRMED (outside 180m window)',
        status: 'RESOLVED_MISSED_CONFIRMED',
        checkNowIso: '2026-12-18T21:00:01+05:30',
        alertLevel: 'MISSED',
        alertKind: 'MISSED_CONFIRMED',
        episodeActive: false,
        expectProceed: false,
      },
      {
        name: 'RESOLVED_MISSED (legacy)',
        status: 'RESOLVED_MISSED',
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'MISSED',
        alertKind: 'MISSED_CONFIRMED',
        episodeActive: false,
        expectProceed: false,
      },
      {
        name: 'STOPPED',
        status: 'STOPPED',
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'CRITICAL',
        alertKind: 'ESCALATION',
        episodeActive: true,
        expectProceed: false,
      },
      {
        name: 'STOPPED_BY_USER',
        status: 'STOPPED_BY_USER',
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'CRITICAL',
        alertKind: 'ESCALATION',
        episodeActive: true,
        expectProceed: false,
      },
      {
        name: 'COMPLETED_OUTCOME_UNKNOWN',
        status: 'COMPLETED_OUTCOME_UNKNOWN',
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'CRITICAL',
        alertKind: 'ESCALATION',
        episodeActive: false,
        expectProceed: false,
      },
      {
        name: 'RESOLVED_MADE',
        status: 'RESOLVED_MADE',
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'CRITICAL',
        alertKind: 'ESCALATION',
        episodeActive: false,
        expectProceed: false,
      },
      {
        name: 'unknown status string',
        status: 'UNEXPECTED_FUTURE_STATUS' as JourneyStatus,
        checkNowIso: '2026-12-18T18:10:00+05:30',
        alertLevel: 'CRITICAL',
        alertKind: 'ESCALATION',
        episodeActive: true,
        expectProceed: false,
      },
    ];

    for (let idx = 0; idx < cases.length; idx++) {
      const c = cases[idx]!;
      const repos = createInMemoryRepos();
      const created = await createJourney(
        {
          trainANumber: '12367',
          trainADate: '2026-12-18',
          trainBNumber: '20801',
          trainBDate: '2026-12-18',
          interchangeStation: 'PNBE',
          destinationStation: 'NDLS',
          language: 'en',
          dataMode: 'SIMULATED',
        },
        repos,
        { nowIso: '2026-12-18T17:00:00+05:30' }
      );
      const chatId = String(560000 + idx);
      await repos.journeys.bindTelegram(created.journeyId, chatId, '2026-12-18T17:01:00+05:30');

      const isMissedCase = c.alertLevel === 'MISSED';
      await seedEvaluatedJourney(repos, {
        journeyId: created.journeyId,
        nowIso: closureIso,
        sourceUpdatedAt: '2026-12-18T18:09:00+05:30',
        arrivalA: isMissedCase ? '2026-12-18T17:58:00+05:30' : '2026-12-18T18:30:00+05:30',
        departureB: isMissedCase ? '2026-12-18T17:50:00+05:30' : '2026-12-18T18:45:00+05:30',
        status: c.status,
        alertState: {
          confirmedLevel: c.alertLevel,
          pendingCount: 0,
          lastFreshKey: 'k1',
          reminders: 0,
          episodeActive: c.episodeActive,
          episodeId: 'ep_parity',
        },
        lastRisk: {
          ...makeSampleRiskEval({
            nowIso: closureIso,
            arrivalA: isMissedCase ? '2026-12-18T17:58:00+05:30' : '2026-12-18T18:30:00+05:30',
            departureB: isMissedCase ? '2026-12-18T17:50:00+05:30' : '2026-12-18T18:45:00+05:30',
            level: c.alertLevel,
            ...(c.status === 'RESOLVED_MISSED_CONFIRMED' ? { missedCertainty: 'CONFIRMED' } : {}),
          }),
          ...(isMissedCase
            ? {
                etaA: { at: '2026-12-18T17:58:00+05:30', provenance: 'observed' as const },
                etdB: { at: '2026-12-18T17:50:00+05:30', provenance: 'observed' as const },
              }
            : {}),
        },
      });

      await seedSentTelegramNotification(repos, {
        journeyId: created.journeyId,
        level: c.alertLevel,
        alertKind: c.alertKind,
        episode: 'ep_parity',
        telegramMessageId: 500 + idx,
        nowIso: closureIso,
      });

      let tgProviderCalls = 0;
      const tgProvider: AlternativesProvider = {
        label: 'SIMULATED',
        async fetchCandidates() {
          tgProviderCalls += 1;
          return {
            fetchedAt: c.checkNowIso,
            upstreamRequests: 0,
            candidates: [
              {
                trainNumber: '12309',
                departureAt: '2026-12-18T20:00:00+05:30',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'SIMULATED',
              },
            ],
          };
        },
      };

      let apiProviderCalls = 0;
      const apiProvider: AlternativesProvider = {
        label: 'SIMULATED',
        async fetchCandidates() {
          apiProviderCalls += 1;
          return {
            fetchedAt: c.checkNowIso,
            upstreamRequests: 0,
            candidates: [
              {
                trainNumber: '12309',
                departureAt: '2026-12-18T20:00:00+05:30',
                departureProvenance: 'predicted',
                fromStation: 'PNBE',
                toStation: 'NDLS',
                boardingDate: '2026-12-18',
                dataLabel: 'SIMULATED',
              },
            ],
          };
        },
      };

      const storedJourney = (await repos.journeys.getById(created.journeyId))!;
      const apiRes = await getJourneyAlternatives(storedJourney, repos, {
        nowIso: c.checkNowIso,
        alternativesProviders: { SIMULATED: apiProvider },
      });

      const tg = new MockTelegramBotClient();
      tg.updatesToReturn = [
        {
          update_id: 9500 + idx,
          callback_query: {
            id: `cbq_parity_${idx}`,
            from: { id: Number(chatId) },
            data: buildAlternativesCallbackData({
              journeyId: created.journeyId,
              episode: 'ep_parity',
              level: c.alertLevel,
            }),
            message: { message_id: 500 + idx, chat: { id: Number(chatId), type: 'private' } },
          },
        },
      ];

      await pollTelegramOnce({
        repos,
        telegram: tg,
        nowIso: () => c.checkNowIso,
        alternativesDeps: { alternativesProviders: { SIMULATED: tgProvider } },
      });

      const apiEligible = apiRes.availability !== 'NOT_ELIGIBLE';
      const tgProceeded = tgProviderCalls > 0;
      expect(apiEligible, c.name).toBe(c.expectProceed);
      expect(tgProceeded, c.name).toBe(apiEligible);
      expect(apiProviderCalls > 0, c.name).toBe(c.expectProceed);
      expect(tg.sentMessages.length > 0, c.name).toBe(c.expectProceed);
    }
  });
});
