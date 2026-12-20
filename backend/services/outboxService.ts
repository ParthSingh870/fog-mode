import { randomUUID } from 'node:crypto';
import type {
  AckRecord,
  Journey,
  NotificationRecord,
  RiskLevel,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { toUtcIso } from '../repositories/timeUtils';
import {
  NonRetryableDeliveryError,
  RetryAfterDeliveryError,
  RoutingOutboxSink,
  TelegramOutboxSink,
  type OutboxDeliverySink,
} from './notificationSink';
import type { ITelegramClient } from './telegramClient';
import { redactTelegramSecrets } from './telegramConfig';

const DEFAULT_CLAIM_LEASE_SECONDS = 30;
const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_MAX_PROCESS = 100;
const DEFAULT_BACKOFF_SECONDS = [15, 60, 300] as const;

const LEVEL_RANK: Record<RiskLevel, number> = {
  UNKNOWN: 0,
  SAFE: 1,
  WATCH: 2,
  AT_RISK: 3,
  CRITICAL: 4,
  MISSED: 5,
};

export interface OutboxDeps {
  repos: RepoBundle;
  sink?: OutboxDeliverySink;
  telegramClient?: ITelegramClient;
  nowIso?: () => string;
  claimLeaseSeconds?: number;
  pageSize?: number;
  maxToProcess?: number;
  backoffSeconds?: readonly number[];
}

export interface OutboxRunSummary {
  scannedCount: number;
  claimedCount: number;
  sentCount: number;
  suppressedCount: number;
  failedRetryableCount: number;
  permanentFailedCount: number;
  contendedCount: number;
  claimLostCount: number;
}

function parseWatchImprovementSeq(
  notificationKey: string | undefined,
  expectedEpisode?: string
): number | undefined {
  if (!notificationKey) return undefined;
  const m = /^(?:TG:)?RECOVERY:([^:]+):WATCH:(\d+)$/.exec(notificationKey);
  if (!m) return undefined;
  if (expectedEpisode !== undefined && m[1] !== expectedEpisode) return undefined;
  const seq = Number(m[2]);
  return Number.isInteger(seq) && seq >= 1 ? seq : undefined;
}

function parseActionableEscSeq(notificationKey: string | undefined): number | undefined {
  if (!notificationKey) return undefined;
  const m = /^(?:TG:)?ESCALATION:[^:]+:(?:CRITICAL|AT_RISK):(\d+)$/.exec(notificationKey);
  return m ? Number(m[1]) : undefined;
}

function getEffectiveDeliveryMs(record: NotificationRecord): number {
  return Date.parse(record.deliveredAt ?? record.sentAt ?? record.createdAt);
}

/**
 * Checks whether a specific channel has a SENT CRITICAL or AT_RISK warning
 * in the active warning cycle (i.e. since the previous WATCH improvement, if any),
 * and rejects obsolete improvement records superseded by a newer improvement cycle.
 */
export function hasChannelActionableWarningInCycle(params: {
  notifications: readonly NotificationRecord[];
  channel: 'DASHBOARD' | 'TELEGRAM';
  episode: string;
  lastImprovementAt?: string;
  lastImprovementEscalationSeq?: number;
  currentImprovementSeq?: number;
  forItem?: NotificationRecord;
}): boolean {
  const {
    notifications,
    channel,
    episode,
    lastImprovementAt,
    lastImprovementEscalationSeq,
    currentImprovementSeq,
    forItem,
  } = params;
  const episodeRecords = notifications.filter((n) => n.episode === episode);
  const channelActionableSent = episodeRecords.filter(
    (n) =>
      n.channel === channel &&
      n.status === 'SENT' &&
      (n.alertKind === 'ESCALATION' || n.alertKind === 'REMINDER') &&
      (n.level === 'CRITICAL' || n.level === 'AT_RISK')
  );
  if (channelActionableSent.length === 0) {
    return false;
  }

  let cutoffMs: number | undefined;
  if (forItem) {
    const itemSeq = parseWatchImprovementSeq(forItem.notificationKey, episode);
    if (itemSeq === undefined) {
      return false;
    }
    if (currentImprovementSeq !== undefined && itemSeq !== currentImprovementSeq) {
      return false;
    }
    const itemCreatedMs = Date.parse(forItem.createdAt);
    const otherImps = episodeRecords.filter((n) => {
      if (n.alertKind !== 'RECOVERY' || n.level !== 'WATCH') return false;
      const nKey = n.notificationKey ?? '';
      const iKey = forItem.notificationKey ?? '';
      if (nKey && iKey && (nKey === iKey || nKey === `TG:${iKey}` || `TG:${nKey}` === iKey)) {
        return false;
      }
      return true;
    });

    const hasNewerImprovement = otherImps.some((n) => {
      const nSeq = parseWatchImprovementSeq(n.notificationKey, episode);
      if (nSeq !== undefined && nSeq > itemSeq) return true;
      const nMs = Date.parse(n.createdAt);
      return !Number.isNaN(itemCreatedMs) && !Number.isNaN(nMs) && nMs > itemCreatedMs;
    });
    if (hasNewerImprovement) {
      return false;
    }

    const priorImps = otherImps.filter((n) => {
      const nSeq = parseWatchImprovementSeq(n.notificationKey, episode);
      if (nSeq !== undefined) return nSeq < itemSeq;
      const nMs = Date.parse(n.createdAt);
      return !Number.isNaN(itemCreatedMs) && !Number.isNaN(nMs) && nMs < itemCreatedMs;
    });

    // Reject if a newer actionable warning cycle was already created/sent strictly after this WATCH item
    const hasNewerActionableWarning = episodeRecords.some((n) => {
      if (
        (n.alertKind !== 'ESCALATION' && n.alertKind !== 'REMINDER') ||
        (n.level !== 'CRITICAL' && n.level !== 'AT_RISK')
      ) {
        return false;
      }
      const nCreatedMs = Date.parse(n.createdAt);
      return !Number.isNaN(itemCreatedMs) && !Number.isNaN(nCreatedMs) && nCreatedMs > itemCreatedMs;
    });
    if (hasNewerActionableWarning) {
      return false;
    }

    if (priorImps.length > 0) {
      cutoffMs = Math.max(
        ...priorImps
          .map((n) => Date.parse(n.createdAt))
          .filter((ms) => !Number.isNaN(ms))
      );
    }
    const maxAllowedMs = !Number.isNaN(itemCreatedMs) ? itemCreatedMs : undefined;
    return channelActionableSent.some((n) => {
      const sentCreatedMs = Date.parse(n.createdAt);
      const deliveryMs = getEffectiveDeliveryMs(n);
      if (
        maxAllowedMs !== undefined &&
        ((!Number.isNaN(sentCreatedMs) && sentCreatedMs > maxAllowedMs) ||
          (!Number.isNaN(deliveryMs) && deliveryMs > maxAllowedMs))
      ) {
        return false;
      }
      if (cutoffMs !== undefined && !Number.isNaN(cutoffMs)) {
        return !Number.isNaN(deliveryMs) && deliveryMs > cutoffMs;
      }
      return true;
    });
  }

  if (lastImprovementAt) {
    const parsed = Date.parse(lastImprovementAt);
    if (!Number.isNaN(parsed)) {
      cutoffMs = parsed;
    }
  }
  if (cutoffMs === undefined && lastImprovementEscalationSeq === undefined) {
    return true;
  }
  return channelActionableSent.some((n) => {
    const escSeq = parseActionableEscSeq(n.notificationKey);
    if (
      lastImprovementEscalationSeq !== undefined &&
      escSeq !== undefined &&
      escSeq > lastImprovementEscalationSeq
    ) {
      return true;
    }
    if (cutoffMs !== undefined && !Number.isNaN(cutoffMs)) {
      const deliveryMs = getEffectiveDeliveryMs(n);
      return !Number.isNaN(deliveryMs) && deliveryMs > cutoffMs;
    }
    return false;
  });
}

function getOutboxKey(record: NotificationRecord): string {
  return record.notificationKey ?? `${record.episode}#${record.level}`;
}

export function evaluateSuppressionReason(params: {
  record: NotificationRecord;
  journey: Journey | null;
  ack: AckRecord | null;
}): string | undefined {
  const { record, journey, ack } = params;
  const isConfirmedMissed =
    record.level === 'MISSED' && record.missedCertainty === 'CONFIRMED';

  if (!journey) {
    return 'SUPPRESSED_JOURNEY_NOT_FOUND';
  }

  // Respect user-initiated STOP for ALL pending deliveries, before any escalation bypass.
  if (journey.status === 'STOPPED_BY_USER' || journey.status === 'STOPPED') {
    return `SUPPRESSED_BY_TERMINAL_STATUS_${journey.status}`;
  }

  // Confirmed missed always supersedes ACK, cooldown, and RESOLVED_MISSED_CONFIRMED self-status.
  if (isConfirmedMissed) {
    if (journey.status === 'COMPLETED_OUTCOME_UNKNOWN') {
      return `SUPPRESSED_BY_TERMINAL_STATUS_${journey.status}`;
    }
    return undefined;
  }

  if (
    journey.status === 'RESOLVED_MISSED_CONFIRMED' ||
    journey.status === 'RESOLVED_MISSED'
  ) {
    return 'SUPPRESSED_BY_CONFIRMED_MISSED';
  }

  if (journey.status === 'COMPLETED_OUTCOME_UNKNOWN') {
    return `SUPPRESSED_BY_TERMINAL_STATUS_${journey.status}`;
  }

  if (journey.status === 'RESOLVED_MADE' && (record.alertKind !== 'RECOVERY' || record.level !== 'SAFE')) {
    return 'SUPPRESSED_BY_TERMINAL_STATUS_RESOLVED_MADE';
  }

  // Authoritative ACK suppression check against separate SK=ACK item.
  // One-time UNKNOWN_NOTICE MUST NOT be suppressed solely because a higher risk level was acknowledged.
  if (ack) {
    const sameNotification =
      ack.ackedNotificationKey !== undefined &&
      record.notificationKey !== undefined &&
      ack.ackedNotificationKey === record.notificationKey;
    if (sameNotification) {
      return 'SUPPRESSED_BY_ACK';
    }

    const ackAppliesToEpisode =
      !ack.ackedEpisodeId || ack.ackedEpisodeId === record.episode;
    const isAckSuppressibleKind =
      record.alertKind === 'ESCALATION' ||
      record.alertKind === 'REMINDER' ||
      record.alertKind === 'MISSED_ESTIMATED';

    if (
      ackAppliesToEpisode &&
      isAckSuppressibleKind &&
      LEVEL_RANK[ack.ackedLevel] >= LEVEL_RANK[record.level]
    ) {
      return 'SUPPRESSED_BY_ACK';
    }
  }

  // Authoritative delivery-time revalidation against current journey alertState and lastRisk.
  const alertState = journey.alertState;
  const activeEpisodeId = alertState.episodeActive ? alertState.episodeId : undefined;
  const isCurrentlyUnknown =
    journey.lastRisk?.level === 'UNKNOWN' || Boolean(alertState.unknownNoticeActive);

  if (record.alertKind === 'UNKNOWN_NOTICE') {
    if (
      !alertState.unknownNoticeActive ||
      (journey.lastRisk && journey.lastRisk.level !== 'UNKNOWN')
    ) {
      return 'SUPPRESSED_BY_UNKNOWN_CLEARED';
    }
    return undefined;
  }

  if (isCurrentlyUnknown) {
    return 'SUPPRESSED_WHILE_UNKNOWN';
  }

  if (record.alertKind === 'REMINDER') {
    if (
      alertState.confirmedLevel !== 'CRITICAL' ||
      activeEpisodeId !== record.episode
    ) {
      return 'SUPPRESSED_BY_SUPERSEDED_OR_CLOSED_EPISODE';
    }
  }

  if (record.alertKind === 'ESCALATION') {
    if (!activeEpisodeId || activeEpisodeId !== record.episode) {
      return 'SUPPRESSED_BY_CLOSED_EPISODE';
    }
    if (LEVEL_RANK[alertState.confirmedLevel] > LEVEL_RANK[record.level]) {
      return 'SUPPRESSED_BY_HIGHER_SEVERITY';
    }
    if (LEVEL_RANK[alertState.confirmedLevel] < LEVEL_RANK[record.level]) {
      return 'SUPPRESSED_BY_DOWNGRADE';
    }
  }

  if (record.alertKind === 'RECOVERY') {
    if (record.level === 'WATCH') {
      const impSeq = parseWatchImprovementSeq(record.notificationKey, record.episode);
      if (impSeq === undefined) {
        return 'SUPPRESSED_BY_SUPERSEDED_IMPROVEMENT';
      }
      if (alertState.improvementSeq !== undefined && impSeq !== alertState.improvementSeq) {
        return 'SUPPRESSED_BY_SUPERSEDED_IMPROVEMENT';
      }
      if (alertState.lastImprovementAt) {
        const lastImpMs = Date.parse(alertState.lastImprovementAt);
        const recMs = Date.parse(record.createdAt);
        if (!Number.isNaN(lastImpMs) && !Number.isNaN(recMs) && recMs < lastImpMs) {
          return 'SUPPRESSED_BY_SUPERSEDED_IMPROVEMENT';
        }
      }

      if (
        !activeEpisodeId ||
        activeEpisodeId !== record.episode ||
        alertState.confirmedLevel !== 'WATCH'
      ) {
        return 'SUPPRESSED_BY_RENEWED_ESCALATION';
      }

      const lastRisk = journey.lastRisk;
      if (!lastRisk || lastRisk.stale) {
        return 'SUPPRESSED_MISSING_OR_STALE_EVALUATION';
      }
      if (
        lastRisk.transferState === 'CONNECTING_DEPARTED' ||
        lastRisk.etdB?.provenance === 'observed'
      ) {
        return 'SUPPRESSED_BY_CONNECTING_DEPARTED';
      }
      if (LEVEL_RANK[lastRisk.level] > LEVEL_RANK['WATCH']) {
        return 'SUPPRESSED_BY_LATEST_RISK_DETERIORATION';
      }
    } else if (
      alertState.episodeActive ||
      alertState.confirmedLevel !== 'SAFE' ||
      (alertState.episodeId !== undefined && alertState.episodeId !== record.episode)
    ) {
      return 'SUPPRESSED_BY_RENEWED_ESCALATION';
    }
  }

  if (record.alertKind === 'ESTIMATED_MISSED_CLEARED') {
    if (
      alertState.confirmedLevel === 'MISSED' ||
      alertState.missedEstimatedNotifiedInEpisode
    ) {
      return 'SUPPRESSED_BY_ESTIMATED_MISSED_RETRIGGERED';
    }
    if (record.level === 'SAFE') {
      if (
        alertState.episodeActive ||
        alertState.confirmedLevel !== 'SAFE' ||
        (alertState.episodeId !== undefined && alertState.episodeId !== record.episode)
      ) {
        return 'SUPPRESSED_BY_RENEWED_ESCALATION';
      }
    } else if (
      activeEpisodeId !== record.episode ||
      alertState.confirmedLevel !== record.level
    ) {
      return 'SUPPRESSED_BY_SUPERSEDED_OR_CLOSED_EPISODE';
    }
  }

  if (record.missedCertainty === 'ESTIMATED' || record.alertKind === 'MISSED_ESTIMATED') {
    if (
      journey.lastRisk?.level === 'SAFE' ||
      journey.lastRisk?.reasons.includes('MISSED_ESTIMATED_CLEARED') ||
      alertState.confirmedLevel !== 'MISSED' ||
      (alertState.episodeId && !alertState.episodeActive && alertState.episodeId === record.episode) ||
      (activeEpisodeId && activeEpisodeId !== record.episode)
    ) {
      return 'SUPPRESSED_BY_ESTIMATED_CLEARED';
    }
  }

  return undefined;
}

/**
 * Independent transactional outbox processor (Phase 4A).
 * Discovers due PENDING / retryable FAILED / expired CLAIMED items via sparse GSI1,
 * claims them atomically using unique claimToken leases, re-validates authoritative
 * journey status + SK=ACK + supersession before delivery, and records terminal or
 * retryable backoff state cleanly.
 */
export async function runOutboxOnce(deps: OutboxDeps): Promise<OutboxRunSummary> {
  const currentNowIso = deps.nowIso ?? (() => new Date().toISOString());
  const sink =
    deps.sink ??
    new RoutingOutboxSink(
      deps.repos.notifications,
      deps.telegramClient
        ? new TelegramOutboxSink(deps.repos.journeys, deps.telegramClient)
        : undefined
    );
  const leaseSeconds = deps.claimLeaseSeconds ?? DEFAULT_CLAIM_LEASE_SECONDS;
  const pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxToProcess = deps.maxToProcess ?? DEFAULT_MAX_PROCESS;
  const backoff = deps.backoffSeconds ?? DEFAULT_BACKOFF_SECONDS;

  let scannedCount = 0;
  let claimedCount = 0;
  let sentCount = 0;
  let suppressedCount = 0;
  let failedRetryableCount = 0;
  let permanentFailedCount = 0;
  let contendedCount = 0;
  let claimLostCount = 0;

  let cursor: string | undefined;
  let done = false;

  while (!done) {
    const remainingBudget = maxToProcess - scannedCount;
    if (remainingBudget <= 0) break;

    const queryNow = toUtcIso(currentNowIso());
    const page = await deps.repos.notifications.listPendingOutboxPage(
      queryNow,
      Math.min(pageSize, remainingBudget),
      cursor
    );

    if (page.items.length === 0) break;

    for (const item of page.items) {
      scannedCount += 1;
      const outboxKey = getOutboxKey(item);
      const claimToken = randomUUID();
      const claimNowUtc = toUtcIso(currentNowIso());
      const claimExpiresAtUtc = toUtcIso(
        new Date(Date.parse(claimNowUtc) + leaseSeconds * 1000).toISOString()
      );

      const claimed = await deps.repos.notifications.claimOutboxForDelivery({
        journeyId: item.journeyId,
        outboxKey,
        claimToken,
        nowUtcIso: claimNowUtc,
        claimExpiresAtUtc,
      });

      if (!claimed) {
        contendedCount += 1;
        continue;
      }
      claimedCount += 1;

      try {
        const [journey, ack] = await Promise.all([
          deps.repos.journeys.getById(item.journeyId),
          deps.repos.ack.get(item.journeyId),
        ]);

        let suppressedReason = evaluateSuppressionReason({
          record: item,
          journey,
          ack,
        });

        if (
          !suppressedReason &&
          ((item.alertKind === 'RECOVERY' && item.level === 'WATCH') ||
            (item.channel === 'TELEGRAM' && item.alertKind === 'RECOVERY') ||
            item.alertKind === 'REMINDER')
        ) {
          const allNotifs = await deps.repos.notifications.listByJourney(item.journeyId);
          if (item.alertKind === 'RECOVERY' && item.level === 'WATCH') {
            const hasPriorChannelWarning = hasChannelActionableWarningInCycle({
              notifications: allNotifs,
              channel: item.channel,
              episode: item.episode,
              currentImprovementSeq: journey?.alertState.improvementSeq,
              forItem: item,
            });
            if (!hasPriorChannelWarning) {
              suppressedReason = 'SUPPRESSED_IMPROVEMENT_NO_PRIOR_CHANNEL_WARNING';
            }
          } else if (item.channel === 'TELEGRAM' && item.alertKind === 'RECOVERY') {
            const hasPriorTgSent = allNotifs.some(
              (n) =>
                n.channel === 'TELEGRAM' &&
                n.episode === item.episode &&
                n.status === 'SENT' &&
                n.alertKind !== 'UNKNOWN_NOTICE'
            );
            if (!hasPriorTgSent) {
              suppressedReason = 'SUPPRESSED_RECOVERY_NO_PRIOR_TELEGRAM_DELIVERY';
            }
          } else if (item.alertKind === 'REMINDER') {
            const hasPriorChannelCritSent = allNotifs.some(
              (n) =>
                n.channel === item.channel &&
                n.episode === item.episode &&
                n.level === 'CRITICAL' &&
                n.alertKind === 'ESCALATION' &&
                n.status === 'SENT'
            );
            if (!hasPriorChannelCritSent) {
              suppressedReason =
                item.channel === 'TELEGRAM'
                  ? 'SUPPRESSED_REMINDER_NO_PRIOR_TELEGRAM_CRITICAL'
                  : 'SUPPRESSED_REMINDER_NO_PRIOR_DASHBOARD_CRITICAL';
            }
          }
        }

        if (suppressedReason) {
          const completeNow = toUtcIso(currentNowIso());
          const completed = await deps.repos.notifications.completeOutboxDelivery({
            journeyId: item.journeyId,
            outboxKey,
            claimToken,
            nowUtcIso: completeNow,
            outcome: 'SUPPRESSED',
            suppressedReason,
          });
          if (completed) {
            suppressedCount += 1;
          } else {
            claimLostCount += 1;
          }
          continue;
        }

        const deliverNow = toUtcIso(currentNowIso());
        if (Date.parse(deliverNow) >= Date.parse(claimExpiresAtUtc)) {
          claimLostCount += 1;
          continue;
        }

        const deliverRes = await sink.deliver(item, deliverNow);

        const doneNow = toUtcIso(currentNowIso());
        const completed = await deps.repos.notifications.completeOutboxDelivery({
          journeyId: item.journeyId,
          outboxKey,
          claimToken,
          nowUtcIso: doneNow,
          outcome: 'SENT',
          telegramMessageId: deliverRes.telegramMessageId,
        });
        if (completed) {
          sentCount += 1;
        } else {
          claimLostCount += 1;
        }
      } catch (err) {
        const failNow = toUtcIso(currentNowIso());
        const nextRetryCount = (item.retryCount ?? 0) + 1;
        const isNonRetryable = err instanceof NonRetryableDeliveryError;
        const maxAttempts = isNonRetryable ? nextRetryCount : (item.maxAttempts ?? 3);
        const delayIdx = Math.min(item.retryCount ?? 0, backoff.length - 1);
        const baseDelaySec = backoff[delayIdx] ?? 60;
        const delaySec =
          err instanceof RetryAfterDeliveryError
            ? Math.max(err.retryAfterSeconds, baseDelaySec)
            : baseDelaySec;
        const nextAttemptAtUtc = toUtcIso(
          new Date(Date.parse(failNow) + delaySec * 1000).toISOString()
        );
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        const errorMessage = redactTelegramSecrets(rawErrMsg);

        const outcome = await deps.repos.notifications.failOutboxDelivery({
          journeyId: item.journeyId,
          outboxKey,
          claimToken,
          nowUtcIso: failNow,
          nextAttemptAtUtc,
          retryCount: nextRetryCount,
          maxAttempts,
          errorMessage,
        });

        if (outcome === 'PERMANENT_FAILED') {
          permanentFailedCount += 1;
        } else if (outcome === 'FAILED') {
          failedRetryableCount += 1;
        } else {
          claimLostCount += 1;
        }
      }
    }

    if (!page.nextCursor) {
      done = true;
    } else {
      cursor = page.nextCursor;
    }
  }

  return {
    scannedCount,
    claimedCount,
    sentCount,
    suppressedCount,
    failedRetryableCount,
    permanentFailedCount,
    contendedCount,
    claimLostCount,
  };
}
