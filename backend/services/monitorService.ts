import { randomUUID } from 'node:crypto';
import {
  buildExplanation,
  computeAdaptivePolling,
  evaluate,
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
import { ClaimedIntentSink, type NotificationSink } from './notificationSink';
import type { SnapshotCoordinator } from './snapshotProviders';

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

      let nextStatus: JourneyStatus = journey.status;
      if (evaluation.level === 'MISSED') {
        nextStatus = 'RESOLVED_MISSED';
      }

      const previousLevel = journey.lastRisk?.level ?? journey.alertState.confirmedLevel;
      const levelChanged = previousLevel !== evaluation.level;

      let notificationIntent: NotificationRecord | undefined;
      let intentText = '';
      let intentEpisode = '';
      if (levelChanged && evaluation.level !== 'SAFE') {
        const explanation = buildExplanation({
          trainANumber: journey.trainANumber,
          trainBNumber: journey.trainBNumber,
          interchangeStation: journey.interchangeStation,
          requiredTransferMinutes: journey.requiredTransferMinutes,
          evaluation,
        });
        intentEpisode = `${journey.trainADate}_${evaluation.level}`;
        intentText = journey.language === 'hinglish' ? explanation.hinglish : explanation.en;
        notificationIntent = {
          journeyId: journey.journeyId,
          level: evaluation.level,
          episode: intentEpisode,
          status: 'CLAIMED',
          channel: 'DASHBOARD',
          messageText: intentText,
          createdAt: commitNowIso,
          retryCount: 0,
        };
      }

      const polling = computeAdaptivePolling({
        nowIso: commitNowIso,
        interchangeTargetIso: evaluation.etaA?.at ?? evaluation.scheduledArrivalA,
        riskLevel: evaluation.level,
        journeyStatus: nextStatus,
        usableRemaining: budgetState.usableRemaining,
        effectiveLimit: budgetState.effectiveLimit,
      });

      const commitEpochSeconds = Math.floor(Date.parse(commitNowIso) / 1000);
      const commitRes = await deps.repos.journeys.commitTickEvaluation({
        journeyId: journey.journeyId,
        leaseToken,
        commitNowIso,
        resolveCommitNowIso: currentNowIso,
        updates: {
          alertState: {
            ...journey.alertState,
            confirmedLevel: evaluation.level,
            lastFreshKey: freshKey,
          },
          previousRisk: journey.lastRisk,
          lastRisk: evaluation,
          lastCheckedAt: commitNowIso,
          lastProcessedTickId: tick.tickId,
          lastTickScheduledAt: tick.scheduledAt,
          nextCheckAt: polling.nextCheckAt ?? journey.nextCheckAt,
          status: nextStatus,
          updatedAt: commitNowIso,
        },
        riskEntry: {
          journeyId: journey.journeyId,
          evaluatedAt: evaluation.evaluatedAt,
          tickId: tick.tickId,
          tickScheduledAt: tick.scheduledAt,
          evaluation,
          decisionReason: levelChanged
            ? `LEVEL_TRANSITION_${previousLevel}_TO_${evaluation.level}`
            : `STEADY_${evaluation.level}`,
          alertDecision: notificationIntent ? 'INTENT_TRIGGERED' : 'NONE',
          notificationIntentRequested: Boolean(notificationIntent),
          notificationIntentStatus: notificationIntent ? 'PERSISTED_CLAIMED' : 'NONE',
          delivered: false,
          notified: false,
        },
        riskTtlEpochSeconds: commitEpochSeconds + 7 * 24 * 3600,
        tickId: tick.tickId,
        tickScheduledAtIso: tick.scheduledAt,
        tickTtlEpochSeconds: commitEpochSeconds + 24 * 3600,
        notificationIntent,
      });

      if (!commitRes.committed) {
        acquiredLeaseToken = null;
        if (commitRes.reason === 'DUPLICATE_TICK') {
          skippedDuplicateOrStaleCount += 1;
          return;
        }
        throw new Error(`Lease rejected when committing journey ${journey.journeyId}`);
      }
      acquiredLeaseToken = null;

      if (commitRes.notificationClaimed) {
        intentsClaimedCount += 1;
        if (deps.notificationSink && !(deps.notificationSink instanceof ClaimedIntentSink)) {
          await deps.notificationSink.recordIntent({
            journeyId: journey.journeyId,
            level: evaluation.level,
            episode: intentEpisode,
            messageText: intentText,
            createdAtIso: commitNowIso,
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
  };
}
