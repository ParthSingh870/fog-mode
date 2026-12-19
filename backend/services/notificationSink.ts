import type {
  DashboardNotificationRecord,
  JourneyRepo,
  NotificationRecord,
  NotificationRepo,
  RiskLevel,
} from '../../shared/types';
import { TelegramApiError, type ITelegramClient } from './telegramClient';
import { redactTelegramSecrets } from './telegramConfig';
import {
  buildAlternativesCallbackData,
  buildGotItCallbackData,
} from './telegramPollerService';

export class NonRetryableDeliveryError extends Error {
  constructor(message: string) {
    super(redactTelegramSecrets(message));
    this.name = 'NonRetryableDeliveryError';
  }
}

export class RetryAfterDeliveryError extends Error {
  public readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds: number) {
    super(redactTelegramSecrets(message));
    this.name = 'RetryAfterDeliveryError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface AlertIntent {
  journeyId: string;
  level: RiskLevel;
  episode: string;
  messageText: string;
  createdAtIso: string;
}

export interface NotificationSink {
  recordIntent(intent: AlertIntent): Promise<{ claimed: boolean }>;
}

/**
 * Outbox delivery sink contract used by the Phase 4A independent outbox processor.
 * Deliveries MUST be idempotent for a given `(journeyId, notificationKey)`.
 */
export interface OutboxDeliverySink {
  deliver(
    record: NotificationRecord,
    deliveredAtIso: string
  ): Promise<{
    delivered: boolean;
    telegramMessageId?: number;
    externalDeliveryStatus?: 'NOT_APPLICABLE_PHASE_4A' | 'TELEGRAM_SENT';
  }>;
}

/**
 * Idempotent dashboard outbox sink: persists `DASH#<notificationKey>` in `NotificationRepo`
 * without making any external network or Telegram calls (deferred to Phase 4B).
 */
export class DashboardSink implements OutboxDeliverySink {
  constructor(private readonly notifications: NotificationRepo) {}

  async deliver(
    record: NotificationRecord,
    deliveredAtIso: string
  ): Promise<{ delivered: boolean; externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A' }> {
    const key = record.notificationKey ?? `${record.episode}#${record.level}`;
    const dashRecord: DashboardNotificationRecord = {
      journeyId: record.journeyId,
      notificationKey: key,
      episode: record.episode,
      level: record.level,
      alertKind: record.alertKind,
      missedCertainty: record.missedCertainty,
      messageText: record.messageText,
      availableAt: deliveredAtIso,
      channel: 'DASHBOARD',
      externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A',
    };
    await this.notifications.saveDashboardNotification(dashRecord);
    return { delivered: true, externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A' };
  }
}

/**
 * Outbox delivery sink for Telegram Bot API (`sendMessage` + inline "Got it" button).
 * Never exposes chat IDs or tokens in thrown errors.
 */
export class TelegramOutboxSink implements OutboxDeliverySink {
  constructor(
    private readonly journeys: JourneyRepo,
    private readonly telegram: ITelegramClient
  ) {}

  async deliver(
    record: NotificationRecord,
    _deliveredAtIso: string
  ): Promise<{
    delivered: boolean;
    telegramMessageId: number;
    externalDeliveryStatus: 'TELEGRAM_SENT';
  }> {
    const journey = await this.journeys.getById(record.journeyId);
    if (!journey || !journey.telegramChatId) {
      throw new NonRetryableDeliveryError(
        `Telegram chat is not bound for journey ${record.journeyId}.`
      );
    }

    const supportsGotIt =
      (record.alertKind === 'ESCALATION' ||
        record.alertKind === 'REMINDER' ||
        record.alertKind === 'MISSED_ESTIMATED') &&
      record.level !== 'SAFE' &&
      record.level !== 'UNKNOWN';

    const supportsAlternatives =
      (record.alertKind === 'ESCALATION' ||
        record.alertKind === 'REMINDER' ||
        record.alertKind === 'MISSED_ESTIMATED' ||
        record.alertKind === 'MISSED_CONFIRMED') &&
      record.level !== 'SAFE' &&
      record.level !== 'UNKNOWN';

    const callbackData =
      record.callbackData ??
      buildGotItCallbackData({
        journeyId: record.journeyId,
        episode: record.episode,
        level: record.level,
      });

    const altCallbackData = buildAlternativesCallbackData({
      journeyId: record.journeyId,
      episode: record.episode,
      level: record.level,
    });

    const buttonLabel =
      journey.language === 'hinglish' ? 'Got it / Samajh gaya ✓' : 'Got it ✓';
    const altButtonLabel =
      journey.language === 'hinglish' ? 'Alternatives dekhein' : 'View Alternatives';

    const keyboardRows: Array<Array<{ text: string; callback_data: string }>> = [];
    if (supportsGotIt) {
      keyboardRows.push([{ text: buttonLabel, callback_data: callbackData }]);
    }
    if (supportsAlternatives) {
      keyboardRows.push([{ text: altButtonLabel, callback_data: altCallbackData }]);
    }

    try {
      const sent = await this.telegram.sendMessage({
        chatId: journey.telegramChatId,
        text: record.messageText,
        replyMarkup:
          keyboardRows.length > 0 ? { inline_keyboard: keyboardRows } : undefined,
      });
      return {
        delivered: true,
        telegramMessageId: sent.message_id,
        externalDeliveryStatus: 'TELEGRAM_SENT',
      };
    } catch (err) {
      if (err instanceof TelegramApiError) {
        if (!err.retryable) {
          throw new NonRetryableDeliveryError(err.message);
        }
        if (err.retryAfterSeconds !== undefined) {
          throw new RetryAfterDeliveryError(err.message, err.retryAfterSeconds);
        }
      }
      throw new Error(
        redactTelegramSecrets(err instanceof Error ? err.message : String(err))
      );
    }
  }
}

/**
 * Multi-channel router ensuring Dashboard and Telegram outbox items deliver independently.
 */
export class RoutingOutboxSink implements OutboxDeliverySink {
  private readonly dashboardSink: DashboardSink;

  constructor(
    notifications: NotificationRepo,
    private readonly telegramSink?: OutboxDeliverySink
  ) {
    this.dashboardSink = new DashboardSink(notifications);
  }

  async deliver(
    record: NotificationRecord,
    deliveredAtIso: string
  ): Promise<{
    delivered: boolean;
    telegramMessageId?: number;
    externalDeliveryStatus?: 'NOT_APPLICABLE_PHASE_4A' | 'TELEGRAM_SENT';
  }> {
    if (record.channel === 'TELEGRAM') {
      if (!this.telegramSink) {
        throw new NonRetryableDeliveryError(
          'Telegram delivery sink is disabled in this environment.'
        );
      }
      return this.telegramSink.deliver(record, deliveredAtIso);
    }
    return this.dashboardSink.deliver(record, deliveredAtIso);
  }
}

/**
 * In-memory test outbox sink supporting deterministic transient failure injection
 * and idempotent tracking for Phase 4A outbox unit/integration tests.
 */
export class FakeOutboxSink implements OutboxDeliverySink {
  public readonly delivered: Array<{ record: NotificationRecord; deliveredAtIso: string }> = [];
  public attempts = 0;
  private remainingFailures = 0;
  private failureMessage = 'Simulated transient sink failure';

  constructor(private readonly options?: { alsoWriteDashboardRepo?: NotificationRepo }) {}

  failNext(count: number, message = 'Simulated transient sink failure'): void {
    this.remainingFailures = count;
    this.failureMessage = message;
  }

  async deliver(
    record: NotificationRecord,
    deliveredAtIso: string
  ): Promise<{ delivered: boolean; externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A' }> {
    this.attempts += 1;
    if (this.remainingFailures > 0) {
      this.remainingFailures -= 1;
      throw new Error(this.failureMessage);
    }

    const key = record.notificationKey ?? `${record.episode}#${record.level}`;
    if (!this.delivered.some((d) => (d.record.notificationKey ?? `${d.record.episode}#${d.record.level}`) === key && d.record.journeyId === record.journeyId)) {
      this.delivered.push({ record, deliveredAtIso });
    }

    if (this.options?.alsoWriteDashboardRepo) {
      const dash = new DashboardSink(this.options.alsoWriteDashboardRepo);
      await dash.deliver(record, deliveredAtIso);
    }

    return { delivered: true, externalDeliveryStatus: 'NOT_APPLICABLE_PHASE_4A' };
  }
}

/**
 * In-memory FakeSink for isolated unit tests.
 */
export class FakeSink implements NotificationSink {
  public readonly intents: AlertIntent[] = [];
  private readonly seen = new Set<string>();

  async recordIntent(intent: AlertIntent): Promise<{ claimed: boolean }> {
    const key = `${intent.journeyId}#${intent.level}#${intent.episode}`;
    if (this.seen.has(key)) {
      return { claimed: false };
    }
    this.seen.add(key);
    this.intents.push(intent);
    return { claimed: true };
  }
}

/**
 * Phase 3 alert intent placeholder backed by conditional NotificationRepo.claim().
 * Deduplicates concurrent/repeated tick intents per (journeyId, level, episode) in DynamoDB.
 * Does not send external Telegram messages (deferred to Phase 4).
 */
export class ClaimedIntentSink implements NotificationSink {
  constructor(private readonly notifications: NotificationRepo) {}

  async recordIntent(intent: AlertIntent): Promise<{ claimed: boolean }> {
    const record: NotificationRecord = {
      journeyId: intent.journeyId,
      level: intent.level,
      episode: intent.episode,
      status: 'CLAIMED',
      channel: 'DASHBOARD',
      messageText: intent.messageText,
      createdAt: intent.createdAtIso,
      retryCount: 0,
    };
    const claimed = await this.notifications.claim(record);
    return { claimed };
  }
}
