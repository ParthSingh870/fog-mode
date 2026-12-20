import { randomUUID } from 'node:crypto';
import {
  buildPolicyNotificationText,
  computeAdaptivePolling,
  decide,
  evaluate,
  formatTelegramAlertText,
} from '../../shared/engine';
import {
  DEFAULT_BUDGET_LIMIT,
  DEFAULT_RESERVE_FLOOR,
  type DataLabel,
  type Journey,
  type JourneyStatus,
  type NotificationRecord,
  type RiskEvaluation,
  type TrainSnapshot,
} from '../../shared/types';
import type { RepoBundle } from '../repositories/inMemoryRepo';
import { resolveBudgetCycleKey, toUtcIso } from '../repositories/timeUtils';
import { toIstIso } from './normaliser';
import {
  ClaimedIntentSink,
  type NotificationSink,
  type OutboxDeliverySink,
} from './notificationSink';
import {
  hasChannelActionableWarningInCycle,
  runOutboxOnce,
  type OutboxRunSummary,
} from './outboxService';
import type { SnapshotCoordinator } from './snapshotProviders';
import type { ITelegramClient } from './telegramClient';
import { buildGotItCallbackData } from './telegramPollerService';

export interface LogicalTick {
  tickId: string;
  scheduledAt: string; // canonical UTC ISO
}

export class InvalidMonitorTickError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMonitorTickError';
  }
}

/**
 * Derives a stable, deterministic logical tick identifier strictly from `scheduledAt`
 * (or immutable SQS SentTimestamp + explicit tickId if `scheduledAt` is absent).
 *
 * - Always uses `tick_<YYYY-MM-DDTHH:mm>` when `scheduledAt` is valid, so different SQS
 *   MessageIds or different EventBridge execution UUIDs for the same scheduled minute
 *   map to the identical deduplication key.
 * - NEVER derives retry identity from current processing wall-clock time.
 */
export function resolveLogicalTick(payload: {
  tickId?: string;
  scheduledAt?: string;
  triggeredAt?: string;
  sqsSentTimestampMs?: string | number;
}): LogicalTick {
  const rawSched = (payload.scheduledAt ?? payload.triggeredAt ?? '').trim();
  const rawTickId = (payload.tickId ?? '').trim();

  const hasExplicitPlaceholder = rawSched.startsWith('<');
  if (rawSched.length > 0 && !hasExplicitPlaceholder) {
    if (Number.isNaN(Date.parse(rawSched))) {
      throw new InvalidMonitorTickError(`Invalid scheduledAt timestamp: "${rawSched}"`);
    }
    const scheduledAt = toUtcIso(rawSched);
    const minuteBucket = scheduledAt.slice(0, 16); // YYYY-MM-DDTHH:mm
    return {
      tickId: `tick_${minuteBucket}`,
      scheduledAt,
    };
  }

  // Fallback only when scheduledAt is missing or an unexpanded scheduler template token:
  // use immutable SQS SentTimestamp (never processing time).
  const sentMs =
    payload.sqsSentTimestampMs !== undefined ? Number(payload.sqsSentTimestampMs) : Number.NaN;
  if (Number.isFinite(sentMs) && sentMs > 0) {
    const scheduledAt = new Date(sentMs).toISOString();
    const minuteBucket = scheduledAt.slice(0, 16);
    const hasValidTickId = rawTickId.length > 0 && !rawTickId.startsWith('<');
    return {
      tickId: hasValidTickId ? rawTickId : `tick_${minuteBucket}`,
      scheduledAt,
    };
  }

  throw new InvalidMonitorTickError(
    'MONITOR_TICK requires a valid scheduledAt ISO timestamp or immutable SQS SentTimestamp.'
  );
}

export interface MonitorTickDeps {
  repos: RepoBundle;
  coordinator: SnapshotCoordinator;
  notificationSink?: NotificationSink;
  outboxSink?: OutboxDeliverySink;
  telegramClient?: ITelegramClient;
  /** Optional optimization to run one outbox pass outside journey leases after commits (default: true). */
  flushOutboxAfterCommit?: boolean;
  workerId?: string;
  nowIso?: () => string;
  leaseDurationSeconds?: number;
  concurrency?: number;
  pageSize?: number;
  evaluationMode?: 'live' | 'retrospective';
  bypassSnapshotCache?: boolean;
  resetDayOfMonth?: number;
  budgetLimit?: number;
  reserveFloor?: number;
}

export interface MonitorTickSummary {
  tickId: string;
  scheduledAt: string;
  dueCount: number;
  processedCount: number;
  skippedDuplicateOrStaleCount: number;
  skippedLeaseContentionCount: number;
  failedCount: number;
  intentsClaimedCount: number;
  outboxSummary?: OutboxRunSummary;
}

function makeMissingSnapshot(
  trainNumber: string,
  startDate: string,
  label: DataLabel,
  nowIso: string
): TrainSnapshot {
  return {
    trainNumber,
    startDate,
    calls: [],
    sourceUpdatedAt: undefined,
    fetchedAt: nowIso,
    label,
    source: label === 'RECORDED' ? 'recorded' : label === 'SIMULATED' ? 'simulated' : 'railradar',
  };
}

/**
 * Checks strict data-mode isolation between journey.dataMode and active provider.
 * Legacy pre-3.1 journeys lacking `dataMode` may run in explicit non-live modes unless
 * prior history indicates a different label, and must NEVER silently trigger LIVE RailRadar calls.
 */
function isJourneyCompatibleWithProvider(
  journey: Journey,
  providerLabel: DataLabel
): boolean {
  if (journey.dataMode) {
    return journey.dataMode === providerLabel;
  }
  if (providerLabel === 'LIVE') {
    return false;
  }
  if (journey.lastRisk?.dataLabel && journey.lastRisk.dataLabel !== providerLabel) {
    return false;
  }
  return true;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  const concurrency = Math.max(1, limit);
  let idx = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      if (current !== undefined) {
        await worker(current);
      }
    }
  });
  await Promise.all(runners);
}

/**
 * Executes one logical MONITOR_TICK across all due journeys with bounded concurrency,
 * lease fencing, duplicate/out-of-order tick protection, snapshot sharing, adaptive polling,
 * and watchdog telemetry.
 */
export async function runMonitorTick(
  rawPayload: {
    tickId?: string;
    scheduledAt?: string;
    triggeredAt?: string;
    sqsSentTimestampMs?: string | number;
  },
  deps: MonitorTickDeps
): Promise<MonitorTickSummary> {
  const currentNowIso = (): string => toIstIso(deps.nowIso ? deps.nowIso() : new Date().toISOString());
  const tickStartIso = currentNowIso();
  const tick = resolveLogicalTick(rawPayload);
  const workerId = deps.workerId ?? `worker_${randomUUID().slice(0, 8)}`;
  const leaseSeconds = deps.leaseDurationSeconds ?? 45;
  const pageSize = deps.pageSize ?? 50;
  const concurrency = deps.concurrency ?? 4;

  await deps.repos.watchdog.recordTickReceived(tickStartIso);

  const dueJourneys: Journey[] = [];
  let cursor: string | undefined;
  do {
    const page = await deps.repos.journeys.listDuePage(tickStartIso, pageSize, cursor);
    dueJourneys.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);

  await deps.repos.watchdog.recordWorkerHeartbeat(tickStartIso, dueJourneys.length);

  let processedCount = 0;
  let skippedDuplicateOrStaleCount = 0;
  let skippedLeaseContentionCount = 0;
  let failedCount = 0;
  let intentsClaimedCount = 0;
  let firstErrorMsg: string | undefined;

  const cycleKey = resolveBudgetCycleKey(
    tickStartIso,
    deps.resetDayOfMonth ?? Number(process.env.RAILRADAR_RESET_DAY ?? 14)
  );
  const budgetState = await deps.repos.budget.get(
    cycleKey,
    deps.budgetLimit ?? DEFAULT_BUDGET_LIMIT,
    deps.reserveFloor ?? DEFAULT_RESERVE_FLOOR
  );

  await runWithConcurrency(dueJourneys, concurrency, async (journey) => {
    let acquiredLeaseToken: string | null = null;
    try {
      // Duplicate & out-of-order tick protection (survives worker restarts & mid-update crashes)
      if (
        journey.lastProcessedTickId === tick.tickId ||
        (await deps.repos.ticks.hasProcessedTick(journey.journeyId, tick.tickId))
      ) {
        skippedDuplicateOrStaleCount += 1;
        return;
      }
      if (journey.lastTickScheduledAt && tick.scheduledAt < journey.lastTickScheduledAt) {
        skippedDuplicateOrStaleCount += 1;
        return;
      }

      const acquireIso = currentNowIso();
      const leaseUntilIso = new Date(Date.parse(acquireIso) + leaseSeconds * 1000).toISOString();
      const leaseToken = await deps.repos.journeys.claimLease(
        journey.journeyId,
        workerId,
        acquireIso,
        leaseUntilIso
      );
      if (!leaseToken) {
        skippedLeaseContentionCount += 1;
        return;
      }
      acquiredLeaseToken = leaseToken;

      const providerLabel = deps.coordinator.providerLabel;
      let evaluation: RiskEvaluation;
      let freshKey = '';

      if (!isJourneyCompatibleWithProvider(journey, providerLabel)) {
        const mismatchNowIso = currentNowIso();
        evaluation = {
          level: 'UNKNOWN',
          reasons: ['DATA_MODE_MISMATCH'],
          dataLabel: journey.dataMode ?? providerLabel,
          evaluatedAt: mismatchNowIso,
          stale: false,
        };
      } else {
        const [resA, resB] = await Promise.all([
          deps.coordinator.getOrFetch({
            trainNumber: journey.trainANumber,
            startDate: journey.trainADate,
            nowIso: acquireIso,
            bypassCache: deps.bypassSnapshotCache,
          }),
          deps.coordinator.getOrFetch({
            trainNumber: journey.trainBNumber,
            startDate: journey.trainBDate,
            nowIso: acquireIso,
            bypassCache: deps.bypassSnapshotCache,
          }),
        ]);

        const evalNowIso = currentNowIso();
        if (Date.parse(evalNowIso) >= Date.parse(leaseUntilIso)) {
          // Abandon expired work cleanly before any notification or persistence write.
          acquiredLeaseToken = null;
          throw new Error(`Lease expired for journey ${journey.journeyId} before commit`);
        }

        const budgetProtected =
          resA.origin === 'budget_protected' || resB.origin === 'budget_protected';

        const trainA =
          resA.snapshot ??
          makeMissingSnapshot(journey.trainANumber, journey.trainADate, providerLabel, evalNowIso);
        const trainB =
          resB.snapshot ??
          makeMissingSnapshot(journey.trainBNumber, journey.trainBDate, providerLabel, evalNowIso);

        freshKey = `${trainA.sourceUpdatedAt ?? 'unknown'}|${trainB.sourceUpdatedAt ?? 'unknown'}`;

        evaluation = evaluate({
          trainA,
          trainB,
          interchangeStation: journey.interchangeStation,
          requiredTransferMinutes: journey.requiredTransferMinutes,
          now: evalNowIso,
          mode: deps.evaluationMode ?? 'live',
        });

        if (budgetProtected) {
          const reasons = evaluation.reasons.includes('API_BUDGET_PROTECTED')
            ? evaluation.reasons
            : [...evaluation.reasons, 'API_BUDGET_PROTECTED' as const];
          evaluation = {
            ...evaluation,
            level: 'UNKNOWN',
            reasons,
          };
        }
      }

      const commitNowIso = currentNowIso();
      if (Date.parse(commitNowIso) >= Date.parse(leaseUntilIso)) {
        acquiredLeaseToken = null;
        throw new Error(`Lease expired for journey ${journey.journeyId} before commit`);
      }

      const existingNotifications = await deps.repos.notifications.listByJourney(journey.journeyId);
      const activeEp = journey.alertState.episodeActive
        ? journey.alertState.episodeId
        : undefined;
      const episodeNotifications = activeEp
        ? existingNotifications.filter((n) => n.episode === activeEp)
        : [];
      const episodeSent = episodeNotifications.filter((n) => n.status === 'SENT');
      const dashboardDeliveredAlert = episodeSent.some(
        (n) => n.channel === 'DASHBOARD' && n.alertKind !== 'UNKNOWN_NOTICE'
      );
      const telegramDeliveredAlert = episodeSent.some(
        (n) => n.channel === 'TELEGRAM' && n.alertKind !== 'UNKNOWN_NOTICE'
      );
      const hasDeliveredAlertInEpisode = journey.telegramChatId
        ? dashboardDeliveredAlert || telegramDeliveredAlert
        : dashboardDeliveredAlert;

      const dashboardActionableDeliveredInCycle = activeEp
        ? hasChannelActionableWarningInCycle({
            notifications: episodeNotifications,
            channel: 'DASHBOARD',
            episode: activeEp,
            lastImprovementAt: journey.alertState.lastImprovementAt,
            lastImprovementEscalationSeq: journey.alertState.lastImprovementEscalationSeq,
          })
        : false;
      const telegramActionableDeliveredInCycle = activeEp
        ? hasChannelActionableWarningInCycle({
            notifications: episodeNotifications,
            channel: 'TELEGRAM',
            episode: activeEp,
            lastImprovementAt: journey.alertState.lastImprovementAt,
            lastImprovementEscalationSeq: journey.alertState.lastImprovementEscalationSeq,
          })
        : false;
      const hasDeliveredActionableAlertInEpisode = journey.telegramChatId
        ? dashboardActionableDeliveredInCycle || telegramActionableDeliveredInCycle
        : dashboardActionableDeliveredInCycle;

      const earliestCriticalDeliveredAt = (channel: 'DASHBOARD' | 'TELEGRAM'): string | undefined =>
        episodeSent
          .filter(
            (n) => n.channel === channel && n.level === 'CRITICAL' && n.alertKind === 'ESCALATION'
          )
          .map((n) => n.deliveredAt ?? n.sentAt)
          .filter((ts): ts is string => Boolean(ts))
          .sort((a, b) => Date.parse(a) - Date.parse(b))[0];

      const dashboardCriticalDeliveredAt = earliestCriticalDeliveredAt('DASHBOARD');
      const telegramCriticalDeliveredAt = earliestCriticalDeliveredAt('TELEGRAM');
      const telegramCritPermanentlyFailed = episodeNotifications.some(
        (n) =>
          n.channel === 'TELEGRAM' &&
          n.level === 'CRITICAL' &&
          n.alertKind === 'ESCALATION' &&
          n.status === 'PERMANENT_FAILED'
      );
      // Never let Dashboard delivery alone start Telegram CRITICAL reminders while Telegram CRITICAL is pending/failed.
      const criticalDeliveredAt =
        journey.telegramChatId && !telegramCritPermanentlyFailed
          ? telegramCriticalDeliveredAt
          : (dashboardCriticalDeliveredAt ?? telegramCriticalDeliveredAt);

      const MAX_ACK_RETRIES = 3;
      let committed = false;
      let commitRes:
        | Awaited<ReturnType<typeof deps.repos.journeys.commitTickEvaluation>>
        | undefined;
      let finalIntent: NotificationRecord | undefined;
      let finalNotifyLevel = evaluation.level;
      let finalEpisodeKey = activeEp ?? 'ep_1';
      let finalIntentText = '';

      for (let ackAttempt = 0; ackAttempt < MAX_ACK_RETRIES; ackAttempt += 1) {
        const attemptIso = currentNowIso();
        if (Date.parse(attemptIso) >= Date.parse(leaseUntilIso)) {
          acquiredLeaseToken = null;
          throw new Error(`Lease expired for journey ${journey.journeyId} before commit`);
        }

        const ack = await deps.repos.ack.get(journey.journeyId);
        const decision = decide({
          previousState: journey.alertState,
          evaluation,
          sourceUpdatedAtA: evaluation.sourceUpdatedAtA,
          sourceUpdatedAtB: evaluation.sourceUpdatedAtB,
          now: attemptIso,
          journeyStatus: journey.status,
          journeyCreatedAt: journey.createdAt,
          scheduledArrivalA: evaluation.scheduledArrivalA,
          scheduledDepartureB: evaluation.scheduledDepartureB,
          expectedDepartureB: evaluation.etdB?.at,
          interchangeTargetIso: evaluation.etaA?.at ?? evaluation.scheduledArrivalA,
          ack,
          hasDeliveredAlertInEpisode,
          hasDeliveredActionableAlertInEpisode,
          criticalDeliveredAt,
        });

        const nextStatus: JourneyStatus = decision.closeStatus ?? journey.status;
        const polling = computeAdaptivePolling({
          nowIso: attemptIso,
          interchangeTargetIso: evaluation.etaA?.at ?? evaluation.scheduledArrivalA,
          riskLevel: evaluation.level,
          missedCertainty: evaluation.missedCertainty,
          journeyStatus: nextStatus,
          usableRemaining: budgetState.usableRemaining,
          effectiveLimit: budgetState.effectiveLimit,
        });

        let notificationIntent: NotificationRecord | undefined;
        const notificationIntents: NotificationRecord[] = [];
        let intentText = '';
        if (
          decision.shouldNotify &&
          decision.notificationKey &&
          decision.alertKind &&
          decision.episodeKey &&
          decision.notifyLevel
        ) {
          const msg = buildPolicyNotificationText({
            trainANumber: journey.trainANumber,
            trainBNumber: journey.trainBNumber,
            interchangeStation: journey.interchangeStation,
            requiredTransferMinutes: journey.requiredTransferMinutes,
            evaluation,
            alertKind: decision.alertKind,
            notifyLevel: decision.notifyLevel,
            reminderNumber: decision.reminderNumber,
          });
          intentText = journey.language === 'hinglish' ? msg.hinglish : msg.en;
          const isWatchImprovement =
            decision.alertKind === 'RECOVERY' && decision.notifyLevel === 'WATCH';
          const allowDashboardIntent =
            (decision.alertKind !== 'REMINDER' || Boolean(dashboardCriticalDeliveredAt)) &&
            (!isWatchImprovement || dashboardActionableDeliveredInCycle) &&
            (decision.alertKind !== 'RECOVERY' || isWatchImprovement || dashboardDeliveredAlert);
          if (allowDashboardIntent) {
            notificationIntent = {
              journeyId: journey.journeyId,
              level: decision.notifyLevel,
              episode: decision.episodeKey,
              notificationKey: decision.notificationKey,
              schemaVersion: 2,
              alertKind: decision.alertKind,
              reminderNumber: decision.reminderNumber,
              missedCertainty: evaluation.missedCertainty,
              status: 'PENDING',
              channel: 'DASHBOARD',
              messageText: intentText,
              createdAt: attemptIso,
              nextAttemptAt: toUtcIso(attemptIso),
              retryCount: 0,
              maxAttempts: 3,
            };
            notificationIntents.push(notificationIntent);
          }

          const allowTelegramIntent =
            Boolean(journey.telegramChatId) &&
            (decision.alertKind !== 'REMINDER' || Boolean(telegramCriticalDeliveredAt)) &&
            (!isWatchImprovement || telegramActionableDeliveredInCycle) &&
            (decision.alertKind !== 'RECOVERY' || isWatchImprovement || telegramDeliveredAlert);
          if (journey.telegramChatId && allowTelegramIntent) {
            const tgText = formatTelegramAlertText({
              trainANumber: journey.trainANumber,
              trainBNumber: journey.trainBNumber,
              interchangeStation: journey.interchangeStation,
              requiredTransferMinutes: journey.requiredTransferMinutes,
              evaluation,
              alertKind: decision.alertKind,
              notifyLevel: decision.notifyLevel,
              language: journey.language,
              reminderNumber: decision.reminderNumber,
            });
            notificationIntents.push({
              journeyId: journey.journeyId,
              level: decision.notifyLevel,
              episode: decision.episodeKey,
              notificationKey: `TG:${decision.notificationKey}`,
              schemaVersion: 2,
              alertKind: decision.alertKind,
              reminderNumber: decision.reminderNumber,
              missedCertainty: evaluation.missedCertainty,
              callbackData: buildGotItCallbackData({
                journeyId: journey.journeyId,
                episode: decision.episodeKey,
                level: decision.notifyLevel,
              }),
              status: 'PENDING',
              channel: 'TELEGRAM',
              messageText: tgText,
              createdAt: attemptIso,
              nextAttemptAt: toUtcIso(attemptIso),
              retryCount: 0,
              maxAttempts: 3,
            });
          }
        }

        const prevSrcAMs = journey.alertState.lastSourceUpdatedAtA
          ? Date.parse(journey.alertState.lastSourceUpdatedAtA)
          : Number.NaN;
        const prevSrcBMs = journey.alertState.lastSourceUpdatedAtB
          ? Date.parse(journey.alertState.lastSourceUpdatedAtB)
          : Number.NaN;
        const evalSrcAMs = evaluation.sourceUpdatedAtA
          ? Date.parse(evaluation.sourceUpdatedAtA)
          : Number.NaN;
        const evalSrcBMs = evaluation.sourceUpdatedAtB
          ? Date.parse(evaluation.sourceUpdatedAtB)
          : Number.NaN;
        const sourceRegressed =
          (!Number.isNaN(prevSrcAMs) && !Number.isNaN(evalSrcAMs) && evalSrcAMs < prevSrcAMs) ||
          (!Number.isNaN(prevSrcBMs) && !Number.isNaN(evalSrcBMs) && evalSrcBMs < prevSrcBMs);
        const preserveLastRisk =
          evaluation.level !== 'UNKNOWN' &&
          Boolean(journey.lastRisk) &&
          (decision.reason === 'CACHED_READ_NO_CLEARANCE' ||
            decision.reason === 'CACHED_READ_NO_ESTIMATED_MISS' ||
            (sourceRegressed && !decision.shouldNotify));

        const attemptEpochSeconds = Math.floor(Date.parse(attemptIso) / 1000);
        commitRes = await deps.repos.journeys.commitTickEvaluation({
          journeyId: journey.journeyId,
          leaseToken,
          commitNowIso: attemptIso,
          resolveCommitNowIso: currentNowIso,
          expectedAckVersion: ack?.ackVersion ?? 0,
          updates: {
            alertState: {
              ...decision.nextState,
              lastFreshKey: decision.isFreshUpdate
                ? (decision.nextState.lastFreshKey ?? freshKey)
                : journey.alertState.lastFreshKey,
            },
            previousRisk: preserveLastRisk ? journey.previousRisk : journey.lastRisk,
            lastRisk: preserveLastRisk && journey.lastRisk ? journey.lastRisk : evaluation,
            lastCheckedAt: attemptIso,
            lastProcessedTickId: tick.tickId,
            lastTickScheduledAt: tick.scheduledAt,
            nextCheckAt: polling.nextCheckAt ?? journey.nextCheckAt,
            status: nextStatus,
            updatedAt: attemptIso,
          },
          riskEntry: {
            journeyId: journey.journeyId,
            evaluatedAt: evaluation.evaluatedAt,
            tickId: tick.tickId,
            tickScheduledAt: tick.scheduledAt,
            evaluation,
            decisionReason: decision.reason,
            assessmentDisposition: preserveLastRisk ? 'REJECTED' : 'ACCEPTED',
            alertDecision: notificationIntents.length > 0 ? 'INTENT_TRIGGERED' : 'NONE',
            notificationIntentRequested: notificationIntents.length > 0,
            notificationIntentStatus: notificationIntents.length > 0 ? 'PERSISTED_CLAIMED' : 'NONE',
            delivered: false,
            notified: false,
          },
          riskTtlEpochSeconds: attemptEpochSeconds + 7 * 24 * 3600,
          tickId: tick.tickId,
          tickScheduledAtIso: tick.scheduledAt,
          tickTtlEpochSeconds: attemptEpochSeconds + 24 * 3600,
          notificationIntent,
          notificationIntents,
        });

        finalIntent = notificationIntent;
        finalNotifyLevel = decision.notifyLevel ?? evaluation.level;
        finalEpisodeKey = decision.episodeKey ?? activeEp ?? 'ep_1';
        finalIntentText = intentText;

        if (commitRes.committed) {
          committed = true;
          break;
        }
        if (commitRes.reason === 'ACK_VERSION_CONFLICT') {
          continue;
        }
        if (commitRes.reason === 'DUPLICATE_TICK') {
          acquiredLeaseToken = null;
          skippedDuplicateOrStaleCount += 1;
          return;
        }
        acquiredLeaseToken = null;
        throw new Error(`Lease rejected when committing journey ${journey.journeyId}`);
      }

      if (!committed || !commitRes) {
        acquiredLeaseToken = null;
        throw new Error(
          `Failed to commit journey ${journey.journeyId} after ACK concurrency retries`
        );
      }
      acquiredLeaseToken = null;

      if (commitRes.notificationClaimed && finalIntent) {
        intentsClaimedCount += 1;
        if (deps.notificationSink && !(deps.notificationSink instanceof ClaimedIntentSink)) {
          await deps.notificationSink.recordIntent({
            journeyId: journey.journeyId,
            level: finalNotifyLevel,
            episode: finalEpisodeKey,
            messageText: finalIntentText,
            createdAtIso: finalIntent.createdAt,
          });
        }
      }

      processedCount += 1;
    } catch (err) {
      if (acquiredLeaseToken) {
        await deps.repos.journeys
          .releaseLease(journey.journeyId, acquiredLeaseToken)
          .catch(() => {});
      }
      failedCount += 1;
      if (!firstErrorMsg) {
        firstErrorMsg = err instanceof Error ? err.message : String(err);
      }
    }
  });

  const shouldFlushOutbox = deps.flushOutboxAfterCommit !== false;
  const outboxSummary = shouldFlushOutbox
    ? await runOutboxOnce({
        repos: deps.repos,
        sink: deps.outboxSink,
        telegramClient: deps.telegramClient,
        nowIso: currentNowIso,
      })
    : undefined;

  const finishedIso = currentNowIso();
  if (failedCount > 0) {
    await deps.repos.watchdog.recordTickError(
      finishedIso,
      firstErrorMsg ?? `${failedCount} journey(s) failed during tick ${tick.tickId}`
    );
  } else {
    await deps.repos.watchdog.recordTickSuccess(finishedIso, dueJourneys.length);
  }

  return {
    tickId: tick.tickId,
    scheduledAt: tick.scheduledAt,
    dueCount: dueJourneys.length,
    processedCount,
    skippedDuplicateOrStaleCount,
    skippedLeaseContentionCount,
    failedCount,
    intentsClaimedCount,
    outboxSummary,
  };
}
