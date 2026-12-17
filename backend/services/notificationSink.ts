import type { NotificationRecord, NotificationRepo, RiskLevel } from '../../shared/types';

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
