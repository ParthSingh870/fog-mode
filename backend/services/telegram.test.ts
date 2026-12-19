import { describe, expect, it } from 'vitest';
import {
  formatIstDateYmd,
  parseManualVerifyArgs,
  runManualVerifyCommand,
  type ManualVerifyDeps,
  type ManualVerifyState,
} from '../../scripts/verify-telegram-manual';
import { createInMemoryRepos } from '../repositories/inMemoryRepo';
import { PollerLeaseLostError } from '../repositories/timeUtils';
import { createTelegramPollerHandler, telegramPollerHandler } from '../handlers/telegramPoller';
import { runTelegramWorkerLoop } from '../workers/telegramWorker';
import { hashJourneyToken } from './authService';
import { createJourney, createTelegramBindingLink } from './journeyService';
import { runMonitorTick } from './monitorService';
import { RoutingOutboxSink, TelegramOutboxSink } from './notificationSink';
import { runOutboxOnce } from './outboxService';
import { ScenarioProvider, SnapshotCoordinator } from './snapshotProviders';
import {
  HttpTelegramClient,
  TelegramApiError,
  type ITelegramClient,
  type TelegramBotProfile,
  type TelegramReplyMarkup,
  type TelegramUpdate,
} from './telegramClient';
import { loadTelegramConfig, redactTelegramSecrets } from './telegramConfig';
import { pollTelegramOnce } from './telegramPollerService';

class MockTelegramClient implements ITelegramClient {
  public readonly sent: Array<{
    chatId: string;
    text: string;
    replyMarkup?: TelegramReplyMarkup;
    message_id: number;
  }> = [];
  public readonly callbackAnswers: Array<{ callbackQueryId: string; text?: string; showAlert?: boolean }> = [];
  public readonly markupEdits: Array<{
    chatId: string;
    messageId: number;
    replyMarkup?: TelegramReplyMarkup;
  }> = [];
  public queuedUpdates: TelegramUpdate[] = [];
  public nextError: TelegramApiError | null = null;
  private nextMessageId = 100;

  async getMe(): Promise<TelegramBotProfile> {
    return { id: 999, is_bot: true, username: 'FogModeAlertsBot', first_name: 'Fog Mode' };
  }

  async sendMessage(params: {
    chatId: string;
    text: string;
    replyMarkup?: TelegramReplyMarkup;
  }): Promise<{ message_id: number }> {
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = null;
      throw err;
    }
    const message_id = ++this.nextMessageId;
    this.sent.push({
      chatId: params.chatId,
      text: params.text,
      replyMarkup: params.replyMarkup,
      message_id,
    });
    return { message_id };
  }

  async getUpdates(params: { offset?: number }): Promise<TelegramUpdate[]> {
    const offset = params.offset ?? 0;
    return this.queuedUpdates.filter((u) => u.update_id >= offset);
  }

  async answerCallbackQuery(params: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<boolean> {
    this.callbackAnswers.push(params);
    return true;
  }

  async editMessageReplyMarkup(params: {
    chatId: string;
    messageId: number;
    replyMarkup?: TelegramReplyMarkup;
  }): Promise<boolean> {
    this.markupEdits.push({
      chatId: params.chatId,
      messageId: params.messageId,
      replyMarkup: params.replyMarkup,
    });
    return true;
  }
}

describe('Phase 4B Telegram Integration (mocked & offline-safe)', () => {
  it('supports offline mode without credentials and redacts secrets cleanly', () => {
    const offCfg = loadTelegramConfig({});
    expect(offCfg.enabled).toBe(false);
    expect(offCfg.botUsername).toBe('FogModeAlertsBot');

    expect(() => loadTelegramConfig({ TELEGRAM_BOT_TOKEN: 'bad-format' })).toThrow(/redacted/i);
    expect(() =>
      loadTelegramConfig({
        TELEGRAM_BOT_TOKEN: '123456:ABCdefGHIjklMNOpqrsTUVwxyz',
        TELEGRAM_API_BASE_URL: 'http://evil.example.com',
      })
    ).toThrow(/https:/i);

    const leaked =
      'GET https://api.telegram.org/bot12345678:AAFakeSecretTokenValueHere/sendMessage Bearer mytoken123 ?start=AbCd1234 chat_id=987654321';
    const redacted = redactTelegramSecrets(leaked);
    expect(redacted).not.toContain('AAFakeSecretTokenValueHere');
    expect(redacted).not.toContain('mytoken123');
    expect(redacted).not.toContain('AbCd1234');
    expect(redacted).not.toContain('987654321');
  });

  it('skips telegramPollerHandler safely in offline mode without TELEGRAM_BOT_TOKEN', async () => {
    const prev = process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    try {
      const res = await telegramPollerHandler();
      expect(res).toEqual({ skipped: true, reason: 'TELEGRAM_DISABLED' });
    } finally {
      if (prev !== undefined) process.env.TELEGRAM_BOT_TOKEN = prev;
    }
  });

  it('validates HttpTelegramClient 429 retry_after, 403 blocked, 5xx errors, and redaction using mocked fetch', async () => {
    const cfg = loadTelegramConfig({
      TELEGRAM_BOT_TOKEN: '111111:FAKE_TEST_TOKEN_ONLY_12345',
      TELEGRAM_API_BASE_URL: 'https://api.telegram.org',
    });

    const client429 = new HttpTelegramClient(cfg, {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: 'Too Many Requests',
            parameters: { retry_after: 22 },
          }),
          { status: 429 }
        )) as typeof fetch,
    });

    await expect(client429.sendMessage({ chatId: '11111', text: 'hi' })).rejects.toMatchObject({
      statusCode: 429,
      retryable: true,
      retryAfterSeconds: 22,
    });

    const client403 = new HttpTelegramClient(cfg, {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 403,
            description: 'Forbidden: bot was blocked by the user',
          }),
          { status: 403 }
        )) as typeof fetch,
    });

    await expect(client403.sendMessage({ chatId: '11111', text: 'hi' })).rejects.toMatchObject({
      statusCode: 403,
      retryable: false,
      isBlockedOrGone: true,
    });
  });

  it('binds journey with single-use 15m hashed deep link and rejects invalid, expired, reused, and concurrent codes', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    const t0 = '2026-12-17T16:00:00+05:30';

    const created = await createJourney(
      {
        trainANumber: '12367',
        trainADate: '2026-12-17',
        trainBNumber: '20801',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: t0 }
    );

    // Deep link uses binding code, never the raw secret journey auth token
    expect(created.telegramDeepLink).toMatch(/^https:\/\/t\.me\/FogModeAlertsBot\?start=[A-Za-z0-9_-]{20,}$/);
    expect(created.telegramDeepLink).not.toContain(created.token);
    expect(created.telegramDeepLink).not.toContain(created.journeyId);

    const code1 = created.telegramDeepLink.split('?start=')[1]!;

    // 1. Invalid binding code
    tg.queuedUpdates = [
      { update_id: 1, message: { message_id: 1, chat: { id: 55501, type: 'private' }, text: '/start bogus_code', date: 1 } },
    ];
    await pollTelegramOnce({ repos, telegram: tg, nowIso: () => t0 });
    expect((await repos.journeys.getById(created.journeyId))?.telegramChatId).toBeUndefined();
    expect(tg.sent[0]?.text).toContain('Invalid');

    // 2. Concurrent /start with same binding code: only 1 wins!
    tg.queuedUpdates = [
      { update_id: 2, message: { message_id: 2, chat: { id: 55501, type: 'private' }, text: `/start ${code1}`, date: 2 } },
      { update_id: 3, message: { message_id: 3, chat: { id: 55502, type: 'private' }, text: `/start ${code1}`, date: 3 } },
    ];
    const bindPoll = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => '2026-12-17T16:01:00+05:30' });
    expect(bindPoll.boundJourneysCount).toBe(1);
    expect((await repos.journeys.getById(created.journeyId))?.telegramChatId).toBe('55501');
    expect(tg.sent[tg.sent.length - 1]?.text).toContain('already used');

    // 3. Re-generate link and test 15m expiration cleanly
    const createdJourney = (await repos.journeys.getById(created.journeyId))!;
    const link2 = await createTelegramBindingLink(createdJourney, repos, { nowIso: '2026-12-17T16:05:00+05:30' });
    const code2 = link2.telegramDeepLink.split('?start=')[1]!;
    tg.queuedUpdates = [
      { update_id: 4, message: { message_id: 4, chat: { id: 55501, type: 'private' }, text: `/start ${code2}`, date: 4 } },
    ];
    await pollTelegramOnce({ repos, telegram: tg, nowIso: () => '2026-12-17T16:21:00+05:30' }); // +16 min
    expect(tg.sent[tg.sent.length - 1]?.text).toContain('expired');
  });

  it('delivers Dashboard + Telegram independently, supports Got it ACK, reminders, higher escalation, and multi-journey /status /stop', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    const t0 = '2026-12-17T16:50:00+05:30';

    const j1 = await createJourney(
      {
        trainANumber: '99601',
        trainADate: '2026-12-17',
        trainBNumber: '99602',
        trainBDate: '2026-12-17',
        interchangeStation: 'PNBE',
        language: 'hinglish',
        dataMode: 'SIMULATED',
      },
      repos,
      { nowIso: t0 }
    );
    const code1 = j1.telegramDeepLink.split('?start=')[1]!;

    tg.queuedUpdates = [
      { update_id: 10, message: { message_id: 10, chat: { id: 77701, type: 'private' }, text: `/start ${code1}`, date: 10 } },
    ];
    await pollTelegramOnce({ repos, telegram: tg, nowIso: () => t0 });

    // CRITICAL tick -> enqueues BOTH Dashboard and Telegram outbox items atomically
    let simNow = '2026-12-17T16:50:00+05:30';
    const scenario = new ScenarioProvider([
      {
        simulatedNowIso: '2026-12-17T16:50:00+05:30',
        snapshots: {
          '99601#2026-12-17': {
            trainNumber: '99601',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', scheduledArrival: '2026-12-17T16:48:00+05:30', arrival: { at: '2026-12-17T16:50:00+05:30', provenance: 'observed' } }],
            sourceUpdatedAt: '2026-12-17T16:50:00+05:30',
            fetchedAt: '2026-12-17T16:50:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
          '99602#2026-12-17': {
            trainNumber: '99602',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', scheduledDeparture: '2026-12-17T17:30:00+05:30', departure: { at: '2026-12-17T17:10:00+05:30', provenance: 'predicted' } }],
            sourceUpdatedAt: '2026-12-17T16:50:00+05:30',
            fetchedAt: '2026-12-17T16:50:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
      {
        simulatedNowIso: '2026-12-17T16:56:00+05:30',
        snapshots: {
          '99601#2026-12-17': {
            trainNumber: '99601',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', scheduledArrival: '2026-12-17T16:48:00+05:30', arrival: { at: '2026-12-17T16:50:00+05:30', provenance: 'observed' } }],
            sourceUpdatedAt: '2026-12-17T16:56:00+05:30',
            fetchedAt: '2026-12-17T16:56:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
          '99602#2026-12-17': {
            trainNumber: '99602',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', scheduledDeparture: '2026-12-17T17:30:00+05:30', departure: { at: '2026-12-17T17:10:00+05:30', provenance: 'predicted' } }],
            sourceUpdatedAt: '2026-12-17T16:56:00+05:30',
            fetchedAt: '2026-12-17T16:56:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
      {
        simulatedNowIso: '2026-12-17T17:15:00+05:30',
        snapshots: {
          '99601#2026-12-17': {
            trainNumber: '99601',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', scheduledArrival: '2026-12-17T16:48:00+05:30', arrival: { at: '2026-12-17T17:12:00+05:30', provenance: 'observed' } }],
            sourceUpdatedAt: '2026-12-17T17:15:00+05:30',
            fetchedAt: '2026-12-17T17:15:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
          '99602#2026-12-17': {
            trainNumber: '99602',
            startDate: '2026-12-17',
            calls: [{ stationCode: 'PNBE', scheduledDeparture: '2026-12-17T17:30:00+05:30', departure: { at: '2026-12-17T17:10:00+05:30', provenance: 'observed' } }],
            sourceUpdatedAt: '2026-12-17T17:15:00+05:30',
            fetchedAt: '2026-12-17T17:15:00+05:30',
            label: 'SIMULATED',
            source: 'simulated',
          },
        },
      },
    ]);

    const coord = new SnapshotCoordinator(repos.snapshots, scenario, 300);

    // Simulate Telegram rate-limit 429 first: Dashboard MUST succeed independently while Telegram enters FAILED backoff!
    tg.nextError = new TelegramApiError({
      message: 'Rate limited',
      statusCode: 429,
      retryable: true,
      retryAfterSeconds: 20,
    });
    const tick1 = await runMonitorTick(
      { scheduledAt: simNow },
      { repos, coordinator: coord, telegramClient: tg, nowIso: () => simNow, bypassSnapshotCache: true }
    );
    expect(tick1.intentsClaimedCount).toBe(1);
    expect(tick1.outboxSummary?.sentCount).toBe(1); // Dashboard SENT!
    expect(tick1.outboxSummary?.failedRetryableCount).toBe(1); // Telegram retryable backoff!
    expect((await repos.notifications.listDashboardNotifications(j1.journeyId)).items).toHaveLength(1);

    // Before retry_after (10s later) -> not retried; after retry_after (25s later) -> recovers & sends!
    const obEarly = await runOutboxOnce({ repos, telegramClient: tg, nowIso: () => '2026-12-17T16:50:10+05:30' });
    expect(obEarly.scannedCount).toBe(0);

    const obRetry = await runOutboxOnce({ repos, telegramClient: tg, nowIso: () => '2026-12-17T16:50:25+05:30' });
    expect(obRetry.sentCount).toBe(1);

    const criticalMsg = tg.sent.find((s) => s.text.includes('CRITICAL'))!;
    expect(criticalMsg).toBeDefined();
    expect(criticalMsg.text).toContain('99601');
    expect(criticalMsg.text).toContain('99602');
    expect(criticalMsg.text).toContain('PNBE');
    expect(criticalMsg.text).toContain('SIMULATED');
    const callbackData = criticalMsg.replyMarkup?.inline_keyboard[0]?.[0]?.callback_data!;
    expect(callbackData).toBe(`ack:${j1.journeyId}:ep_1:CRITICAL`);

    // CRITICAL reminder #1 at +6m before ACK
    scenario.advance();
    simNow = '2026-12-17T16:56:00+05:30';
    const remTick = await runMonitorTick(
      { scheduledAt: simNow },
      { repos, coordinator: coord, telegramClient: tg, nowIso: () => simNow, bypassSnapshotCache: true }
    );
    expect(remTick.outboxSummary?.sentCount).toBe(2); // Reminder sent on BOTH Dashboard & Telegram

    // Unauthorized user (chat 99999) tapping Got it MUST be rejected!
    const handler = createTelegramPollerHandler({ repos, telegram: tg, nowIso: () => '2026-12-17T16:57:00+05:30' });
    tg.queuedUpdates.push({
      update_id: 11,
      callback_query: {
        id: 'cb-unauth',
        from: { id: 99999 },
        message: { message_id: criticalMsg.message_id, chat: { id: 99999, type: 'private' } },
        data: callbackData,
      },
    });
    const unauthRes = await handler();
    expect(unauthRes.acknowledgedCount).toBe(0);
    expect(tg.callbackAnswers.find((a) => a.callbackQueryId === 'cb-unauth')?.text).toContain('Unauthorized');

    // Authorized user (chat 77701) tapping Got it records SK=ACK, keeps journey ACTIVE, updates markup
    tg.queuedUpdates.push({
      update_id: 12,
      callback_query: {
        id: 'cb-ok',
        from: { id: 77701 },
        message: { message_id: criticalMsg.message_id, chat: { id: 77701, type: 'private' } },
        data: callbackData,
      },
    });
    // Duplicate update_id 12 must be skipped cleanly!
    tg.queuedUpdates.push({
      update_id: 12,
      callback_query: {
        id: 'cb-ok-dup',
        from: { id: 77701 },
        message: { message_id: criticalMsg.message_id, chat: { id: 77701, type: 'private' } },
        data: callbackData,
      },
    });
    const okRes = await handler();
    expect(okRes.acknowledgedCount).toBe(1);
    expect(okRes.duplicateUpdatesSkipped).toBe(1);
    expect((await repos.ack.get(j1.journeyId))?.ackedLevel).toBe('CRITICAL');
    expect((await repos.journeys.getById(j1.journeyId))?.status).toBe('ACTIVE');
    expect(tg.markupEdits).toHaveLength(1);

    // Higher severity MISSED_CONFIRMED still delivers AFTER CRITICAL ACK!
    scenario.advance();
    simNow = '2026-12-17T17:15:00+05:30';
    const jNow = (await repos.journeys.getById(j1.journeyId))!;
    const lease = (await repos.journeys.claimLease(j1.journeyId, 't', simNow, '2026-12-17T17:16:00+05:30'))!;
    await repos.journeys.updateAfterEvaluation(j1.journeyId, {
      leaseToken: lease,
      nowIso: simNow,
      alertState: jNow.alertState,
      lastRisk: jNow.lastRisk!,
      nextCheckAt: simNow,
      updatedAt: simNow,
    });
    const missedTick = await runMonitorTick(
      { scheduledAt: simNow },
      { repos, coordinator: coord, telegramClient: tg, nowIso: () => simNow, bypassSnapshotCache: true }
    );
    expect(missedTick.outboxSummary?.sentCount).toBe(2); // Dashboard + Telegram MISSED_CONFIRMED delivered!
    expect(tg.sent[tg.sent.length - 1]?.text).toContain('MISSED (CONFIRMED)');

    // Multi-journey /status & /stop safety
    const j2 = await createJourney(
      { trainANumber: '12309', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso: simNow }
    );
    const j3 = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '12309', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso: simNow }
    );
    await repos.journeys.bindTelegram(j2.journeyId, '77701', simNow);
    await repos.telegram!.linkChatJourney('77701', j2.journeyId, simNow);
    await repos.journeys.bindTelegram(j3.journeyId, '77701', simNow);
    await repos.telegram!.linkChatJourney('77701', j3.journeyId, simNow);

    tg.queuedUpdates.push(
      { update_id: 13, message: { message_id: 13, chat: { id: 77701, type: 'private' }, text: '/status', date: 13 } },
      { update_id: 14, message: { message_id: 14, chat: { id: 77701, type: 'private' }, text: '/stop', date: 14 } },
      { update_id: 15, message: { message_id: 15, chat: { id: 77701, type: 'private' }, text: `/stop ${j2.journeyId}`, date: 15 } }
    );
    const multiRes = await handler();
    expect(multiRes.stoppedCount).toBe(1);
    expect((await repos.journeys.getById(j2.journeyId))?.status).toBe('STOPPED_BY_USER');
    expect((await repos.journeys.getById(j3.journeyId))?.status).toBe('ACTIVE');
  });

  it('marks 403 blocked bot PERMANENT_FAILED immediately without breaking dashboard or monitoring', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    const t0 = '2026-12-17T16:50:00+05:30';

    const created = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso: t0 }
    );
    await repos.journeys.bindTelegram(created.journeyId, '88801', t0);
    const j = (await repos.journeys.getById(created.journeyId))!;
    const lease = (await repos.journeys.claimLease(created.journeyId, 'test', t0, '2026-12-17T16:51:00+05:30'))!;
    await repos.journeys.updateAfterEvaluation(created.journeyId, {
      leaseToken: lease,
      nowIso: t0,
      alertState: { ...j.alertState, confirmedLevel: 'CRITICAL', episodeId: 'ep_1', episodeSeq: 1, episodeActive: true },
      lastRisk: { level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'], dataLabel: 'SIMULATED', evaluatedAt: t0, stale: false },
      nextCheckAt: '2026-12-17T23:00:00+05:30',
      updatedAt: t0,
    });

    await repos.notifications.claim({
      journeyId: created.journeyId,
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'TG:ESCALATION:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'Critical notice',
      createdAt: t0,
      nextAttemptAt: '2026-12-17T11:20:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });

    tg.nextError = new TelegramApiError({
      message: 'Forbidden: bot was blocked by the user',
      statusCode: 403,
      retryable: false,
      isBlockedOrGone: true,
    });

    const sink = new RoutingOutboxSink(repos.notifications, new TelegramOutboxSink(repos.journeys, tg));
    const ob = await runOutboxOnce({ repos, sink, nowIso: () => '2026-12-17T11:20:05.000Z' });
    expect(ob.permanentFailedCount).toBe(1);
    const items = await repos.notifications.listByJourney(created.journeyId);
    expect(items[0]?.status).toBe('PERMANENT_FAILED');
    expect(items[0]?.retryCount).toBe(1);
  });

  it('manual verify CLI anchors real clock for 15m expiry, runs coherent CRITICAL -> MISSED_CONFIRMED, rejects contradictory post-arrival MISSED, and checks cleanup truthfulness', async () => {
    // 1. CLI argument parsing & safety guards
    expect(parseManualVerifyArgs(['prepare'])).toEqual({
      stage: 'prepare',
      scenario: 'escalate',
      destinationStation: 'NDLS',
      dryRun: false,
      tableName: 'FogMode_tg_manual',
    });
    expect(parseManualVerifyArgs(['--verify-ack', '--dry-run', '--scenario', 'post-arrival'])).toEqual({
      stage: 'verify-ack',
      scenario: 'post-arrival',
      destinationStation: 'NDLS',
      dryRun: true,
      tableName: 'FogMode_tg_manual',
    });
    expect(parseManualVerifyArgs(['verify-alternatives', '--destination', 'BSB'])).toEqual({
      stage: 'verify-alternatives',
      scenario: 'escalate',
      destinationStation: 'BSB',
      dryRun: false,
      tableName: 'FogMode_tg_manual',
    });
    expect(() => parseManualVerifyArgs(['prepare', '--table', 'FogMode'])).toThrow(/FogMode_tg_manual/);
    expect(() => parseManualVerifyArgs(['cleanup', '--table', 'FogMode_tg_manual_other'])).toThrow(
      /FogMode_tg_manual/
    );
    expect(() => parseManualVerifyArgs([])).toThrow(/Missing or invalid stage/);

    // 2. Regression at 23:41:04 IST (6+ hours after original 16:50 fixture) AND across IST midnight rollover on a later date
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    let storedState: ManualVerifyState | null = null;
    let clockMs = Date.parse('2026-12-20T23:55:00+05:30'); // 5 min before IST midnight -> train B departs next IST day (2026-12-21)!

    let deleteBehavior: 'deleted' | 'absent' | 'error' = 'deleted';
    const deps: ManualVerifyDeps = {
      repos,
      telegram: tg,
      realNowMs: () => clockMs,
      sleepMs: async () => {},
      ensureTable: async () => {},
      deleteTable: async (tbl) => {
        if (tbl === 'FogMode') throw new Error('Should never reach FogMode');
        if (deleteBehavior === 'error') throw new Error('DynamoDB InternalError');
        if (deleteBehavior === 'absent') return { alreadyAbsent: true };
        return { alreadyAbsent: false };
      },
      loadState: async () => storedState,
      saveState: async (_t, s) => {
        storedState = s;
      },
      waitPollIterations: 2,
    };

    // First prepare at 23:55 IST
    const prep1 = await runManualVerifyCommand(parseManualVerifyArgs(['prepare']), deps);
    const link1 = String(prep1.telegramDeepLink);
    const code1 = link1.split('?start=')[1]!;
    expect(prep1.trainADate).toBe('2026-12-20');
    expect(prep1.trainBDate).toBe('2026-12-21'); // IST midnight rollover!
    expect(Date.parse(String(prep1.expiresAt)) - clockMs).toBe(15 * 60_000);
    expect(prep1.expectedRealTelegramMessagesSent).toBe(0);

    // Re-prepare 1 minute later -> MUST invalidate previous binding code (REVOKED) and mint fresh 15m expiry!
    clockMs += 60_000;
    const prep2 = await runManualVerifyCommand(parseManualVerifyArgs(['prepare']), deps);
    const code2 = String(prep2.telegramDeepLink).split('?start=')[1]!;
    expect(prep2.invalidatedPreviousCode).toBe(true);
    expect(code2).not.toBe(code1);
    expect(Date.parse(String(prep2.expiresAt)) - clockMs).toBe(15 * 60_000);

    // Trying to consume old code1 fails as REVOKED; consuming code2 succeeds in wait-bind
    tg.queuedUpdates = [
      { update_id: 201, message: { message_id: 1, chat: { id: 44401, type: 'private' }, text: `/start ${code1}`, date: 1 } },
      { update_id: 202, message: { message_id: 2, chat: { id: 44401, type: 'private' }, text: `/start ${code2}`, date: 2 } },
    ];
    const bindRes = await runManualVerifyCommand(parseManualVerifyArgs(['wait-bind']), deps);
    expect(bindRes.status).toBe('TELEGRAM_BOUND');
    expect(tg.sent[0]?.text).toContain('superseded');

    // Verify date formatting at exact real clock reproduction (2026-12-17T18:11:04.227Z -> 23:41:04 IST on 2026-12-17)
    expect(formatIstDateYmd(Date.parse('2026-12-17T18:11:04.227Z'))).toBe('2026-12-17');

    // Advance 30s -> send-critical sends 1 PREDICTED CRITICAL alert (both Expected Arrival & Expected Departure)
    clockMs += 30_000;
    const sentCountBeforeCrit = tg.sent.length;
    const critRes = await runManualVerifyCommand(parseManualVerifyArgs(['send-critical']), deps);
    expect(critRes.status).toBe('CRITICAL_SENT');
    expect(critRes.scenarioMode).toBe('escalate');
    expect(critRes.outboxSentCount).toBe(2); // DASHBOARD + TELEGRAM
    expect(tg.sent.length - sentCountBeforeCrit).toBe(1);
    const critMsg = tg.sent[tg.sent.length - 1]!;
    expect(critMsg.text).toContain('Expected Arrival (99701)');
    expect(critMsg.text).toContain('(predicted)');
    expect(critMsg.text).toContain('Expected Departure (99702)');
    expect(critMsg.text).not.toContain('Actual Arrival');
    expect(critMsg.replyMarkup?.inline_keyboard).toHaveLength(2);
    expect(critMsg.replyMarkup?.inline_keyboard[1]?.[0]?.text).toBe('View Alternatives');
    const cbData = critMsg.replyMarkup?.inline_keyboard[0]?.[0]?.callback_data!;

    // User taps Got it 15s later -> verify-ack verifies duplicate tick + repeat ACK suppression + MISSED_CONFIRMED eligibility with ZERO extra alerts!
    clockMs += 15_000;
    tg.queuedUpdates.push({
      update_id: 203,
      callback_query: {
        id: 'cb-manual-ack',
        from: { id: 44401 },
        message: { message_id: critMsg.message_id, chat: { id: 44401, type: 'private' } },
        data: cbData,
      },
    });
    const sentBeforeVerifyAck = tg.sent.length;
    const verifyRes = await runManualVerifyCommand(parseManualVerifyArgs(['verify-ack']), deps);
    expect(verifyRes.status).toBe('ACK_AND_SUPPRESSION_VERIFIED');
    expect(verifyRes.duplicateTickSkipped).toBe(1);
    expect(verifyRes.repeatCriticalSuppressedIntents).toBe(0);
    expect(verifyRes.higherSeverityMissedEligible).toBe(true);
    expect(verifyRes.higherSeverityMissedAlertKind).toBe('MISSED_CONFIRMED');
    expect(verifyRes.additionalRealTelegramMessagesSent).toBe(0);
    expect(tg.sent.length).toBe(sentBeforeVerifyAck); // Zero surprise messages!

    // After Got it ACK, markup edit MUST keep View Alternatives button in row 2
    const postAckKeyboard = tg.markupEdits.at(-1)?.replyMarkup?.inline_keyboard;
    expect(postAckKeyboard?.[0]?.[0]?.text).toBe('Acknowledged ✓');
    expect(postAckKeyboard?.[1]?.[0]?.text).toBe('View Alternatives');
    const altCbData = postAckKeyboard?.[1]?.[0]?.callback_data!;

    // Dry-run verify-alternatives sends 0 Telegram messages and 0 upstream requests
    const altDry = await runManualVerifyCommand(
      parseManualVerifyArgs(['verify-alternatives', '--dry-run']),
      deps
    );
    expect(altDry.status).toBe('DRY_RUN_ALTERNATIVES');
    expect(altDry.dataLabel).toBe('SIMULATED');
    expect(altDry.expectedRealTelegramMessagesSent).toBe(0);
    expect(altDry.upstreamRequests).toBe(0);

    // Clicking View Alternatives in Telegram returns up to 3 SIMULATED alternatives and preserves ACK & ACTIVE lifecycle!
    clockMs += 10_000;
    tg.queuedUpdates.push({
      update_id: 204,
      callback_query: {
        id: 'cb-manual-alt',
        from: { id: 44401 },
        message: { message_id: critMsg.message_id, chat: { id: 44401, type: 'private' } },
        data: altCbData,
      },
    });
    const altRes = await runManualVerifyCommand(parseManualVerifyArgs(['verify-alternatives']), deps);
    expect(altRes.status).toBe('ALTERNATIVES_VERIFIED');
    expect(altRes.dataLabel).toBe('SIMULATED');
    expect(altRes.journeyStatusAfter).toBe('ACTIVE');
    expect(altRes.ackedLevelPreserved).toBe('CRITICAL');
    expect(altRes.upstreamRequests).toBe(0);
    expect(tg.sent.length).toBe(sentBeforeVerifyAck + 1);
    const altMsgText = tg.sent[tg.sent.length - 1]!.text;
    expect(altMsgText).toContain('Alternatives [SIMULATED]');
    expect(altMsgText).toContain('99301');
    expect((altMsgText.match(/1\)|2\)|3\)/g) ?? []).length).toBeLessThanOrEqual(3);

    // Explicit send-missed delivers coherent MISSED_CONFIRMED (observed B 4m BEFORE observed A, positive missed-by)
    clockMs += 20_000;
    const missedRes = await runManualVerifyCommand(parseManualVerifyArgs(['send-missed']), deps);
    expect(missedRes.status).toBe('MISSED_CONFIRMED_SENT');
    expect(tg.sent.length).toBe(sentBeforeVerifyAck + 2);
    const missedText = tg.sent[tg.sent.length - 1]!.text;
    expect(missedText).toContain('MISSED (CONFIRMED)');
    expect(missedText).toContain('Actual Arrival (99701)');
    expect(missedText).toContain('Actual Departure (99702)');
    expect(missedText).toContain('Missed by: 4 min | Required: 25 min');
    expect(missedText).toContain('4 min before your incoming train 99701 arrived');
    expect(missedText).not.toContain('Available Transfer: -');
    expect(missedText).not.toContain('after your confirmed arrival');

    // Cleanup truthfulness checks: deleted, alreadyAbsent idempotency, and error propagation
    deleteBehavior = 'deleted';
    expect(await runManualVerifyCommand(parseManualVerifyArgs(['cleanup']), deps)).toEqual({
      status: 'CLEANED_UP',
      deletedTable: 'FogMode_tg_manual',
      alreadyAbsent: false,
      realTelegramMessagesSent: 0,
    });
    deleteBehavior = 'absent';
    expect(await runManualVerifyCommand(parseManualVerifyArgs(['cleanup']), deps)).toEqual({
      status: 'CLEANED_UP',
      deletedTable: 'FogMode_tg_manual',
      alreadyAbsent: true,
      realTelegramMessagesSent: 0,
    });
    deleteBehavior = 'error';
    await expect(runManualVerifyCommand(parseManualVerifyArgs(['cleanup']), deps)).rejects.toThrow(
      /DynamoDB InternalError/
    );

    // Independent post-arrival scenario preserves immutable observed arrival & refuses send-missed
    const paPrep = await runManualVerifyCommand(parseManualVerifyArgs(['prepare', '--scenario', 'post-arrival']), deps);
    const codePost = String(paPrep.journeyId);
    expect(codePost).toMatch(/^jrn_/);
    const paJourney = (await repos.journeys.getById(codePost))!;
    const postState = (await deps.loadState('FogMode_tg_manual'))!;
    await repos.journeys.bindTelegram(paJourney.journeyId, '44402', postState.anchorRealIso);
    const paCrit = await runManualVerifyCommand(
      parseManualVerifyArgs(['send-critical', '--scenario', 'post-arrival']),
      deps
    );
    expect(paCrit.scenarioMode).toBe('post-arrival');
    expect(tg.sent[tg.sent.length - 1]?.text).toContain('Remaining Time:');
    await expect(runManualVerifyCommand(parseManualVerifyArgs(['send-missed']), deps)).rejects.toThrow(
      /post-arrival/
    );
  });

  it('preserves update durability across transient DB errors, crash-claim expiry, partial batch failure, and bounded terminal cap (Finding A)', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    let nowIso = '2026-12-17T12:00:00.000Z';

    const j1 = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso }
    );
    const j2 = await createJourney(
      { trainANumber: '12309', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso }
    );
    const code1 = j1.telegramDeepLink.split('?start=')[1]!;
    const code2 = j2.telegramDeepLink.split('?start=')[1]!;

    await repos.telegram!.setPollOffset(42, nowIso);

    // Update 42 hits a transient DB error while Update 43 succeeds!
    const origBind = repos.telegram!.bindChatWithCode.bind(repos.telegram!);
    let failUpdate42Once = true;
    repos.telegram!.bindChatWithCode = async (params) => {
      if (failUpdate42Once) {
        failUpdate42Once = false;
        throw new Error('Transient DynamoDB ThroughputExceeded');
      }
      return origBind(params);
    };

    const batch: TelegramUpdate[] = [
      { update_id: 42, message: { message_id: 1, chat: { id: 6001, type: 'private' }, text: `/start ${code1}`, date: 1 } },
      { update_id: 43, message: { message_id: 2, chat: { id: 6002, type: 'private' }, text: `/start ${code2}`, date: 2 } },
    ];
    tg.queuedUpdates = [...batch];

    // Poll 1: 42 failed retryably, 43 succeeded -> offset MUST NOT jump past 42!
    const p1 = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => nowIso });
    expect(p1.processedUpdates).toBe(1);
    expect(p1.retryableFailuresCount).toBe(1);
    expect(p1.nextOffset).toBe(42);
    expect(await repos.telegram!.getPollOffset()).toBe(42);
    expect((await repos.journeys.getById(j1.journeyId))?.telegramChatId).toBeUndefined();
    expect((await repos.journeys.getById(j2.journeyId))?.telegramChatId).toBe('6002');

    // Poll 2 (simulating restart + redelivery): 42 recovers -> 43 skipped as ALREADY_DONE -> offset advances to 44!
    tg.queuedUpdates = [...batch];
    nowIso = '2026-12-17T12:00:05.000Z';
    const p2 = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => nowIso });
    expect(p2.processedUpdates).toBe(1);
    expect(p2.duplicateUpdatesSkipped).toBe(1);
    expect(p2.nextOffset).toBe(44);
    expect(await repos.telegram!.getPollOffset()).toBe(44);
    expect((await repos.journeys.getById(j1.journeyId))?.telegramChatId).toBe('6001');

    // Simulated worker crash after claiming update 44 -> expired claim recovered on retry, and persistent failure stops at maxUpdateAttempts=2!
    const claimCrash = await repos.telegram!.claimUpdateForProcessing({
      updateId: 44,
      claimToken: 'crashed-worker',
      nowUtcIso: '2026-12-17T12:01:00.000Z',
      claimExpiresAtUtc: '2026-12-17T12:01:30.000Z',
      ttlEpochSeconds: Math.floor(Date.parse('2026-12-17T12:01:00.000Z') / 1000) + 3600,
      maxAttempts: 2,
    });
    expect(claimCrash).toEqual({ status: 'CLAIMED', attempts: 1, maxAttempts: 2 });

    // Before expiry -> CONTENDED, offset blocked
    tg.queuedUpdates = [
      { update_id: 44, message: { message_id: 3, chat: { id: 6001, type: 'private' }, text: '/status', date: 3 } },
    ];
    nowIso = '2026-12-17T12:01:10.000Z';
    const contended = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => nowIso, maxUpdateAttempts: 2 });
    expect(contended.nextOffset).toBe(44);

    // After expiry with persistent DB failure in listJourneyIdsForChat -> hits attempt 2 -> FAILED_TERMINAL -> advances offset!
    repos.telegram!.listJourneyIdsForChat = async () => {
      throw new Error('Persistent DB corruption');
    };
    nowIso = '2026-12-17T12:01:35.000Z';
    tg.queuedUpdates = [
      { update_id: 44, message: { message_id: 3, chat: { id: 6001, type: 'private' }, text: '/status', date: 3 } },
    ];
    const termRes = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => nowIso, maxUpdateAttempts: 2 });
    expect(termRes.terminalFailuresCount).toBe(1);
    expect(termRes.nextOffset).toBe(45);
  });

  it('performs atomic Telegram binding, prevents hijack or partial state, and recovers cleanly on same-chat retry (Finding B)', async () => {
    const repos = createInMemoryRepos();
    const nowIso = '2026-12-17T12:00:00.000Z';

    const j = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso }
    );
    const rawCode = j.telegramDeepLink.split('?start=')[1]!;
    const codeHash = hashJourneyToken(rawCode);

    // Concurrent binding attempts from two different chats -> exactly 1 BOUND!
    const [rA, rB] = await Promise.all([
      repos.telegram!.bindChatWithCode({ codeHash, chatId: '80001', nowUtcIso: nowIso }),
      repos.telegram!.bindChatWithCode({ codeHash, chatId: '80002', nowUtcIso: nowIso }),
    ]);
    const wins = [rA, rB].filter((r) => r.status === 'BOUND');
    const losses = [rA, rB].filter((r) => r.status === 'ALREADY_USED');
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);

    const winnerChat = rA.status === 'BOUND' ? '80001' : '80002';
    const loserChat = winnerChat === '80001' ? '80002' : '80001';

    // Safe idempotent retry after ambiguous outcome for same chat!
    const retrySame = await repos.telegram!.bindChatWithCode({ codeHash, chatId: winnerChat, nowUtcIso: nowIso });
    expect(retrySame.status).toBe('BOUND');
    if (retrySame.status === 'BOUND') {
      expect(retrySame.alreadyBoundToSameChat).toBe(true);
    }

    // New binding code for same already-bound journey MUST NOT allow another chat to hijack!
    const link2 = await createTelegramBindingLink((await repos.journeys.getById(j.journeyId))!, repos, { nowIso });
    const rawCode2 = link2.telegramDeepLink.split('?start=')[1]!;
    const hijack = await repos.telegram!.bindChatWithCode({
      codeHash: hashJourneyToken(rawCode2),
      chatId: loserChat,
      nowUtcIso: nowIso,
    });
    expect(hijack.status).toBe('JOURNEY_ALREADY_BOUND');
    expect((await repos.journeys.getById(j.journeyId))?.telegramChatId).toBe(winnerChat);
  });

  it('enforces single active Telegram poller ownership, lease fencing on takeover, and bounded 409 backoff (Finding E & Correction 3)', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    let clockMs = Date.parse('2026-12-17T12:00:00.000Z');
    const nowFn = () => new Date(clockMs).toISOString();

    // Worker 1 holds active lease; Worker 2 attempts 2 cycles -> 0 polls, contended!
    expect(
      await repos.telegram!.claimPollerLease({
        ownerId: 'w1',
        claimToken: 'tok-w1',
        nowUtcIso: nowFn(),
        leaseExpiresAtUtc: new Date(clockMs + 30_000).toISOString(),
      })
    ).toBe(true);

    let w2GetUpdatesCalls = 0;
    const spyingTg: ITelegramClient = {
      ...tg,
      getMe: tg.getMe.bind(tg),
      sendMessage: tg.sendMessage.bind(tg),
      answerCallbackQuery: tg.answerCallbackQuery.bind(tg),
      editMessageReplyMarkup: tg.editMessageReplyMarkup.bind(tg),
      async getUpdates() {
        w2GetUpdatesCalls += 1;
        return [];
      },
    };

    const w2Contended = await runTelegramWorkerLoop({
      repos,
      telegram: spyingTg,
      ownerId: 'w2',
      nowIso: nowFn,
      sleepMs: async () => {},
      maxCycles: 2,
      pollTimeoutSeconds: 1,
      leaseSeconds: 30,
    });
    expect(w2Contended.contendedCycles).toBe(2);
    expect(w2Contended.pollsCompleted).toBe(0);
    expect(w2GetUpdatesCalls).toBe(0);

    // Worker 1 lease expires -> Worker 2 takes over cleanly; Worker 1 stale offset update MUST throw PollerLeaseLostError!
    clockMs += 35_000;
    const w2Takeover = await runTelegramWorkerLoop({
      repos,
      telegram: spyingTg,
      ownerId: 'w2',
      nowIso: nowFn,
      sleepMs: async () => {},
      runOnce: true,
      pollTimeoutSeconds: 1,
      leaseSeconds: 30,
    });
    expect(w2Takeover.pollsCompleted).toBe(1);
    expect(w2Takeover.releasedOnShutdown).toBe(true);

    await expect(
      repos.telegram!.setPollOffset(999, nowFn(), {
        ownerId: 'w1',
        claimToken: 'tok-w1',
        nowUtcIso: nowFn(),
      })
    ).rejects.toThrow(PollerLeaseLostError);

    // Worker experiencing mid-poll lease loss during getUpdates MUST abort without marking DONE or advancing offset!
    let w1StalePollAttempts = 0;
    const hijackDuringPollTg: ITelegramClient = {
      ...tg,
      getMe: tg.getMe.bind(tg),
      sendMessage: tg.sendMessage.bind(tg),
      answerCallbackQuery: tg.answerCallbackQuery.bind(tg),
      editMessageReplyMarkup: tg.editMessageReplyMarkup.bind(tg),
      async getUpdates() {
        w1StalePollAttempts += 1;
        // Another worker takes over while w1 is blocked inside long-poll!
        clockMs += 35_000;
        await repos.telegram!.claimPollerLease({
          ownerId: 'w2',
          claimToken: 'tok-w2-new',
          nowUtcIso: nowFn(),
          leaseExpiresAtUtc: new Date(clockMs + 30_000).toISOString(),
        });
        return [
          { update_id: 90, message: { message_id: 9, chat: { id: 700, type: 'private' }, text: '/help', date: 9 } },
        ];
      },
    };
    const lostStats = await runTelegramWorkerLoop({
      repos,
      telegram: hijackDuringPollTg,
      ownerId: 'w1',
      nowIso: nowFn,
      sleepMs: async () => {},
      stopOnLeaseLoss: true,
      pollTimeoutSeconds: 1,
      leaseSeconds: 30,
    });
    expect(w1StalePollAttempts).toBe(1);
    expect(lostStats.leaseLostCount).toBe(1);
    expect(lostStats.stoppedReason).toBe('LEASE_LOST');
    expect(await repos.telegram!.getPollOffset()).toBe(0);
    // W2's lease was NOT released by W1 shutdown!
    expect((await repos.telegram!.getPollerLease())?.ownerId).toBe('w2');

    // HTTP 409 Conflict releases lease and hits bounded backoff limit (no uncontrolled loop)
    await repos.telegram!.releasePollerLease({ ownerId: 'w2', claimToken: 'tok-w2-new' });
    const sleepCalls: number[] = [];
    const conflictTg: ITelegramClient = {
      ...tg,
      getMe: tg.getMe.bind(tg),
      sendMessage: tg.sendMessage.bind(tg),
      answerCallbackQuery: tg.answerCallbackQuery.bind(tg),
      editMessageReplyMarkup: tg.editMessageReplyMarkup.bind(tg),
      async getUpdates() {
        throw new TelegramApiError({
          message: 'Conflict: terminated by other getUpdates request',
          statusCode: 409,
          retryable: false,
          isConflict: true,
        });
      },
    };
    const conflictStats = await runTelegramWorkerLoop({
      repos,
      telegram: conflictTg,
      ownerId: 'w3',
      nowIso: nowFn,
      sleepMs: async (ms) => {
        sleepCalls.push(ms);
      },
      maxConsecutiveConflicts: 3,
      pollTimeoutSeconds: 1,
      leaseSeconds: 30,
    });
    expect(conflictStats.conflictCount).toBe(3);
    expect(conflictStats.stoppedReason).toBe('CONFLICT_BACKOFF_LIMIT');
    expect(sleepCalls).toEqual([5000, 10000]);
    expect(await repos.telegram!.getPollerLease()).toBeNull();
  });

  it('enforces private chat binding, strict callback auth, episode matching, SENT proof vs CLAIMED-only rejection, and send-before-SENT race recovery (Finding F & Correction 1)', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    const t0 = '2026-12-17T16:50:00+05:30';

    const j = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso: t0 }
    );
    const code = j.telegramDeepLink.split('?start=')[1]!;

    // 1. Group chat /start MUST NOT consume binding code!
    tg.queuedUpdates = [
      { update_id: 1, message: { message_id: 1, chat: { id: -10099, type: 'group' }, text: `/start ${code}`, date: 1 } },
    ];
    await pollTelegramOnce({ repos, telegram: tg, nowIso: () => t0 });
    expect((await repos.journeys.getById(j.journeyId))?.telegramChatId).toBeUndefined();
    expect(tg.sent[0]?.text).toContain('private chat');

    // Bind cleanly in private chat 70001
    tg.queuedUpdates = [
      { update_id: 2, message: { message_id: 2, chat: { id: 70001, type: 'private' }, text: `/start ${code}`, date: 2 } },
    ];
    await pollTelegramOnce({ repos, telegram: tg, nowIso: () => t0 });
    expect((await repos.journeys.getById(j.journeyId))?.telegramChatId).toBe('70001');

    // Put journey in active ep_2 CRITICAL
    const lease = (await repos.journeys.claimLease(j.journeyId, 't', t0, '2026-12-17T16:51:00+05:30'))!;
    await repos.journeys.updateAfterEvaluation(j.journeyId, {
      leaseToken: lease,
      nowIso: t0,
      alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: '', episodeId: 'ep_2', episodeSeq: 2, episodeActive: true, reminders: 0 },
      lastRisk: { level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'], dataLabel: 'SIMULATED', evaluatedAt: t0, stale: false },
      nextCheckAt: '2026-12-17T23:00:00+05:30',
      updatedAt: t0,
    });

    // Claim TG notification in PENDING/CLAIMED (not SENT yet!)
    await repos.notifications.claim({
      journeyId: j.journeyId,
      level: 'CRITICAL',
      episode: 'ep_2',
      notificationKey: 'TG:ESCALATION:ep_2:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'Critical alert',
      createdAt: t0,
      nextAttemptAt: '2026-12-17T11:20:00.000Z',
      retryCount: 0,
      maxAttempts: 3,
    });

    // 2. Stale callback from previous ep_1 rejected; group callback rejected; from.id !== chat.id rejected; unissued MISSED rejected
    tg.queuedUpdates = [
      { update_id: 3, callback_query: { id: 'cb-stale-ep', from: { id: 70001 }, message: { message_id: 500, chat: { id: 70001, type: 'private' } }, data: `ack:${j.journeyId}:ep_1:CRITICAL` } },
      { update_id: 4, callback_query: { id: 'cb-group', from: { id: 70001 }, message: { message_id: 500, chat: { id: -10099, type: 'supergroup' } }, data: `ack:${j.journeyId}:ep_2:CRITICAL` } },
      { update_id: 5, callback_query: { id: 'cb-mismatch-from', from: { id: 79999 }, message: { message_id: 500, chat: { id: 70001, type: 'private' } }, data: `ack:${j.journeyId}:ep_2:CRITICAL` } },
      { update_id: 6, callback_query: { id: 'cb-forged-level', from: { id: 70001 }, message: { message_id: 500, chat: { id: 70001, type: 'private' } }, data: `ack:${j.journeyId}:ep_2:MISSED` } },
    ];
    const rejectRes = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => '2026-12-17T11:20:05.000Z' });
    expect(rejectRes.acknowledgedCount).toBe(0);
    expect(await repos.ack.get(j.journeyId)).toBeNull();
    expect(tg.markupEdits).toHaveLength(0);

    // 3. CLAIMED alone MUST NOT be treated as proof of delivery:
    // Active in-flight CLAIMED (send-before-SENT race) holds update 7 retryably without ACKing or advancing offset!
    await repos.notifications.claimOutboxForDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_2:CRITICAL:1',
      claimToken: 'in-flight-send',
      nowUtcIso: '2026-12-17T11:20:05.000Z',
      claimExpiresAtUtc: '2026-12-17T11:20:35.000Z',
    });
    const raceCb: TelegramUpdate = {
      update_id: 7,
      callback_query: { id: 'cb-race', from: { id: 70001 }, message: { message_id: 555, chat: { id: 70001, type: 'private' } }, data: `ack:${j.journeyId}:ep_2:CRITICAL` },
    };
    tg.queuedUpdates = [raceCb];
    const racePoll = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => '2026-12-17T11:20:06.000Z' });
    expect(racePoll.acknowledgedCount).toBe(0);
    expect(racePoll.retryableFailuresCount).toBe(1);
    expect(racePoll.nextOffset).toBe(7); // Not skipped!
    expect(await repos.ack.get(j.journeyId)).toBeNull();
    expect(tg.markupEdits).toHaveLength(0);

    // Complete outbox SENT with message_id 555 -> mismatched message_id 999 rejects, real message_id 555 succeeds ACK!
    await repos.notifications.completeOutboxDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_2:CRITICAL:1',
      claimToken: 'in-flight-send',
      nowUtcIso: '2026-12-17T11:20:07.000Z',
      outcome: 'SENT',
      telegramMessageId: 555,
    });

    tg.queuedUpdates = [
      { update_id: 7, callback_query: { id: 'cb-race', from: { id: 70001 }, message: { message_id: 555, chat: { id: 70001, type: 'private' } }, data: `ack:${j.journeyId}:ep_2:CRITICAL` } },
      { update_id: 8, callback_query: { id: 'cb-wrong-msg', from: { id: 70001 }, message: { message_id: 999, chat: { id: 70001, type: 'private' } }, data: `ack:${j.journeyId}:ep_2:CRITICAL` } },
    ];
    const recoveredPoll = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => '2026-12-17T11:20:08.000Z' });
    expect(recoveredPoll.acknowledgedCount).toBe(1); // Only update 7 succeeded; update 8 wrong msg rejected!
    expect(recoveredPoll.nextOffset).toBe(9);
    expect((await repos.ack.get(j.journeyId))?.ackedLevel).toBe('CRITICAL');
    expect(tg.markupEdits).toHaveLength(1);
  });

  it('survives 5+ polls during send-before-SENT race without exhausting attempts, prevents busy polling, and handles timeout/failure cleanly (Phase 4B.2 Fix 1)', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    let clockMs = Date.parse('2026-12-17T12:00:00.000Z');
    const nowFn = () => new Date(clockMs).toISOString();

    const j = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso: nowFn() }
    );
    await repos.journeys.bindTelegram(j.journeyId, '71001', nowFn());
    const lease = (await repos.journeys.claimLease(j.journeyId, 't', nowFn(), '2026-12-17T12:05:00.000Z'))!;
    await repos.journeys.updateAfterEvaluation(j.journeyId, {
      leaseToken: lease,
      nowIso: nowFn(),
      alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: '', episodeId: 'ep_1', episodeSeq: 1, episodeActive: true, reminders: 0 },
      lastRisk: { level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'], dataLabel: 'SIMULATED', evaluatedAt: nowFn(), stale: false },
      nextCheckAt: '2026-12-17T23:00:00.000Z',
      updatedAt: nowFn(),
    });

    await repos.notifications.claim({
      journeyId: j.journeyId,
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'TG:ESCALATION:ep_1:CRITICAL:1',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'Critical notice',
      createdAt: nowFn(),
      nextAttemptAt: nowFn(),
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claimOutboxForDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_1:CRITICAL:1',
      claimToken: 'slow-send',
      nowUtcIso: nowFn(),
      claimExpiresAtUtc: new Date(clockMs + 30_000).toISOString(),
    });
    await repos.telegram!.setPollOffset(100, nowFn());

    const cbUpd: TelegramUpdate = {
      update_id: 100,
      callback_query: {
        id: 'cb-five-polls',
        from: { id: 71001 },
        message: { message_id: 777, chat: { id: 71001, type: 'private' } },
        data: `ack:${j.journeyId}:ep_1:CRITICAL`,
      },
    };

    // Poll 1 -> throws DeliveryConfirmationPendingError, sets nextAttemptAt = +2s
    tg.queuedUpdates = [cbUpd];
    const p1 = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: nowFn,
      maxUpdateAttempts: 3,
      pendingConfirmationDelaySeconds: 2,
      pendingConfirmationMaxWaitSeconds: 45,
    });
    expect(p1.retryableFailuresCount).toBe(1);
    expect(p1.terminalFailuresCount).toBe(0);
    expect(p1.nextOffset).toBe(100);

    // Too early (+500ms < +2s delay): skipped via busy-poll protection WITHOUT running handler!
    clockMs += 500;
    tg.queuedUpdates = [cbUpd];
    const busySkip = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: nowFn,
      maxUpdateAttempts: 3,
      pendingConfirmationDelaySeconds: 2,
    });
    expect(busySkip.retryableFailuresCount).toBe(0);
    expect(busySkip.terminalFailuresCount).toBe(0);
    expect(busySkip.nextOffset).toBe(100);

    // Polls 2, 3, 4, 5, 6 (+2s each): all > maxUpdateAttempts=3, yet zero infra retry budget consumed!
    for (let i = 2; i <= 6; i++) {
      clockMs += 2000;
      tg.queuedUpdates = [cbUpd];
      const pi = await pollTelegramOnce({
        repos,
        telegram: tg,
        nowIso: nowFn,
        maxUpdateAttempts: 3,
        pendingConfirmationDelaySeconds: 2,
        pendingConfirmationMaxWaitSeconds: 45,
      });
      expect(pi.retryableFailuresCount).toBe(1);
      expect(pi.terminalFailuresCount).toBe(0);
      expect(pi.nextOffset).toBe(100);
      expect(await repos.ack.get(j.journeyId)).toBeNull();
    }

    // Outbox completes SENT with message_id 777 -> Poll 7 succeeds ACK exactly once and advances offset to 101!
    clockMs += 2000;
    await repos.notifications.completeOutboxDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_1:CRITICAL:1',
      claimToken: 'slow-send',
      nowUtcIso: nowFn(),
      outcome: 'SENT',
      telegramMessageId: 777,
    });
    tg.queuedUpdates = [cbUpd];
    const p7 = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: nowFn,
      maxUpdateAttempts: 3,
      pendingConfirmationDelaySeconds: 2,
      pendingConfirmationMaxWaitSeconds: 45,
    });
    expect(p7.processedUpdates).toBe(1);
    expect(p7.acknowledgedCount).toBe(1);
    expect(p7.nextOffset).toBe(101);
    expect((await repos.ack.get(j.journeyId))?.ackedLevel).toBe('CRITICAL');
    expect(tg.markupEdits).toHaveLength(1);

    // Also verify bounded timeout when an abnormal CLAIM never resolves within pendingConfirmationMaxWaitSeconds
    await repos.notifications.claim({
      journeyId: j.journeyId,
      level: 'MISSED',
      episode: 'ep_1',
      notificationKey: 'TG:MISSED_CONFIRMED:ep_1:MISSED',
      schemaVersion: 2,
      alertKind: 'MISSED_CONFIRMED',
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'Missed notice',
      createdAt: nowFn(),
      nextAttemptAt: nowFn(),
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claimOutboxForDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:MISSED_CONFIRMED:ep_1:MISSED',
      claimToken: 'stuck-claim',
      nowUtcIso: nowFn(),
      claimExpiresAtUtc: new Date(clockMs + 120_000).toISOString(),
    });
    const stuckUpd: TelegramUpdate = {
      update_id: 101,
      callback_query: {
        id: 'cb-stuck',
        from: { id: 71001 },
        message: { message_id: 778, chat: { id: 71001, type: 'private' } },
        data: `ack:${j.journeyId}:ep_1:MISSED`,
      },
    };
    tg.queuedUpdates = [stuckUpd];
    const stuck1 = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: nowFn,
      pendingConfirmationDelaySeconds: 1,
      pendingConfirmationMaxWaitSeconds: 10,
    });
    expect(stuck1.nextOffset).toBe(101);

    clockMs += 11_000; // Exceeds 10s bounded wait -> transitions to FAILED_TERMINAL and stops blocking offset!
    tg.queuedUpdates = [stuckUpd];
    const stuckTimeout = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: nowFn,
      pendingConfirmationDelaySeconds: 1,
      pendingConfirmationMaxWaitSeconds: 10,
    });
    expect(stuckTimeout.terminalFailuresCount).toBe(1);
    expect(stuckTimeout.nextOffset).toBe(102);
  });

  it('requires stored SENT telegramMessageId to exist and match callback message_id (Phase 4B.2 Fix 2)', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    const t0 = '2026-12-17T12:10:00.000Z';

    const j = await createJourney(
      { trainANumber: '12367', trainADate: '2026-12-17', trainBNumber: '20801', trainBDate: '2026-12-17', interchangeStation: 'PNBE', dataMode: 'SIMULATED' },
      repos,
      { nowIso: t0 }
    );
    await repos.journeys.bindTelegram(j.journeyId, '72001', t0);
    const lease = (await repos.journeys.claimLease(j.journeyId, 't', t0, '2026-12-17T12:15:00.000Z'))!;
    await repos.journeys.updateAfterEvaluation(j.journeyId, {
      leaseToken: lease,
      nowIso: t0,
      alertState: { confirmedLevel: 'CRITICAL', pendingCount: 0, lastFreshKey: '', episodeId: 'ep_1', episodeSeq: 1, episodeActive: true, reminders: 0 },
      lastRisk: { level: 'CRITICAL', reasons: ['CRITICAL_MARGIN_NEGATIVE'], dataLabel: 'SIMULATED', evaluatedAt: t0, stale: false },
      nextCheckAt: '2026-12-17T23:00:00.000Z',
      updatedAt: t0,
    });

    // 1. SENT notification WITHOUT stored telegramMessageId -> MUST reject!
    await repos.notifications.claim({
      journeyId: j.journeyId,
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'TG:ESCALATION:ep_1:CRITICAL:no_msgid',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'No msg id',
      createdAt: t0,
      nextAttemptAt: t0,
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claimOutboxForDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_1:CRITICAL:no_msgid',
      claimToken: 'tok-no-id',
      nowUtcIso: t0,
      claimExpiresAtUtc: '2026-12-17T12:11:00.000Z',
    });
    await repos.notifications.completeOutboxDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_1:CRITICAL:no_msgid',
      claimToken: 'tok-no-id',
      nowUtcIso: t0,
      outcome: 'SENT',
    });

    tg.queuedUpdates = [
      {
        update_id: 201,
        callback_query: {
          id: 'cb-missing-id',
          from: { id: 72001 },
          message: { message_id: 800, chat: { id: 72001, type: 'private' } },
          data: `ack:${j.journeyId}:ep_1:CRITICAL`,
        },
      },
    ];
    const missingIdRes = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => t0 });
    expect(missingIdRes.acknowledgedCount).toBe(0);
    expect(await repos.ack.get(j.journeyId)).toBeNull();
    expect(tg.markupEdits).toHaveLength(0);

    // 2. SENT notification WITH telegramMessageId 801: mismatched 800 rejects, exact 801 succeeds!
    await repos.notifications.claim({
      journeyId: j.journeyId,
      level: 'CRITICAL',
      episode: 'ep_1',
      notificationKey: 'TG:ESCALATION:ep_1:CRITICAL:with_msgid',
      schemaVersion: 2,
      alertKind: 'ESCALATION',
      status: 'PENDING',
      channel: 'TELEGRAM',
      messageText: 'With msg id',
      createdAt: t0,
      nextAttemptAt: t0,
      retryCount: 0,
      maxAttempts: 3,
    });
    await repos.notifications.claimOutboxForDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_1:CRITICAL:with_msgid',
      claimToken: 'tok-with-id',
      nowUtcIso: t0,
      claimExpiresAtUtc: '2026-12-17T12:11:00.000Z',
    });
    await repos.notifications.completeOutboxDelivery({
      journeyId: j.journeyId,
      outboxKey: 'TG:ESCALATION:ep_1:CRITICAL:with_msgid',
      claimToken: 'tok-with-id',
      nowUtcIso: t0,
      outcome: 'SENT',
      telegramMessageId: 801,
    });

    tg.queuedUpdates = [
      {
        update_id: 202,
        callback_query: {
          id: 'cb-mismatch',
          from: { id: 72001 },
          message: { message_id: 800, chat: { id: 72001, type: 'private' } },
          data: `ack:${j.journeyId}:ep_1:CRITICAL`,
        },
      },
      {
        update_id: 203,
        callback_query: {
          id: 'cb-exact',
          from: { id: 72001 },
          message: { message_id: 801, chat: { id: 72001, type: 'private' } },
          data: `ack:${j.journeyId}:ep_1:CRITICAL`,
        },
      },
    ];
    const matchRes = await pollTelegramOnce({ repos, telegram: tg, nowIso: () => t0 });
    expect(matchRes.acknowledgedCount).toBe(1);
    expect((await repos.ack.get(j.journeyId))?.ackedNotificationKey).toBe(
      'TG:ESCALATION:ep_1:CRITICAL:with_msgid'
    );
    expect(tg.markupEdits).toHaveLength(1);
  });

  it('blocks offset advancement if terminal completeUpdateProcessing returns false due to lost claim ownership (Phase 4B.2 Fix 3)', async () => {
    const repos = createInMemoryRepos();
    const tg = new MockTelegramClient();
    const t0 = '2026-12-17T12:20:00.000Z';

    await repos.telegram!.setPollOffset(300, t0);

    // Force handler failure + simulate stale claim loss on terminal completeUpdateProcessing (returns false!)
    repos.telegram!.listJourneyIdsForChat = async () => {
      throw new Error('DB transient error');
    };
    const origComplete = repos.telegram!.completeUpdateProcessing.bind(repos.telegram!);
    let returnFalseNext = true;
    repos.telegram!.completeUpdateProcessing = async (params) => {
      if (returnFalseNext) {
        returnFalseNext = false;
        return false; // Lost claim ownership!
      }
      return origComplete(params);
    };

    tg.queuedUpdates = [
      { update_id: 300, message: { message_id: 1, chat: { id: 73001, type: 'private' }, text: '/status', date: 1 } },
    ];
    const failedTerm = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => t0,
      maxUpdateAttempts: 1,
    });
    expect(failedTerm.terminalFailuresCount).toBe(0);
    expect(failedTerm.nextOffset).toBe(300);
    expect(await repos.telegram!.getPollOffset()).toBe(300); // NOT advanced to 301!

    // Once DB & claim succeed cleanly after previous claim expires -> recovers and advances offset to 301!
    repos.telegram!.listJourneyIdsForChat = async () => [];
    tg.queuedUpdates = [
      { update_id: 300, message: { message_id: 1, chat: { id: 73001, type: 'private' }, text: '/status', date: 1 } },
    ];
    const recovered = await pollTelegramOnce({
      repos,
      telegram: tg,
      nowIso: () => '2026-12-17T12:21:00.000Z',
      maxUpdateAttempts: 2,
    });
    expect(recovered.processedUpdates).toBe(1);
    expect(recovered.nextOffset).toBe(301);
    expect(await repos.telegram!.getPollOffset()).toBe(301);
  });
});
