import type {
  DataLabel,
  Provenance,
  ReasonCode,
  RiskEvaluation,
  RiskLevel,
  StationCall,
  TimePoint,
  TrainSnapshot,
} from '../types';
import { ENGINE_CONFIG } from './config';

export interface EvaluateInput {
  trainA: TrainSnapshot;
  trainB: TrainSnapshot;
  interchangeStation: string;
  requiredTransferMinutes: number;
  /** Injected current time (ISO-8601). Engine never calls Date.now(). */
  now: string;
  /** Optional override for stale threshold (e.g. max(15, 2 * pollIntervalMinutes)). */
  staleThresholdMinutes?: number;
  /**
   * 'live' (default): enforces stale-feed check, post-arrival transfer uncertainty, and B-departed outcome unknown.
   * 'retrospective': evaluates archival recorded snapshots at their observed timestamps without live staleness.
   */
  mode?: 'live' | 'retrospective';
  /** Explicit passenger confirmation that physical transfer is complete (never inferred from alert ack). */
  transferCompleted?: boolean;
}

const MS_PER_MINUTE = 60_000;

function parseIsoMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

function findStationCall(snapshot: TrainSnapshot, stationCode: string): StationCall | undefined {
  const target = stationCode.trim().toUpperCase();
  return snapshot.calls.find((c) => c.stationCode.trim().toUpperCase() === target);
}

function resolveDataLabel(a: DataLabel, b: DataLabel): DataLabel {
  if (a === 'SIMULATED' || b === 'SIMULATED') return 'SIMULATED';
  if (a === 'RECORDED' || b === 'RECORDED') return 'RECORDED';
  return 'LIVE';
}

function isLiveTrackedProvenance(provenance: Provenance | undefined): boolean {
  return provenance === 'observed' || provenance === 'predicted' || provenance === 'derived';
}

function classifyMargin(pessimisticMarginMinutes: number): RiskLevel {
  const { safeMin, watchMin, atRiskMin } = ENGINE_CONFIG.thresholdsMinutes;
  if (pessimisticMarginMinutes >= safeMin) return 'SAFE';
  if (pessimisticMarginMinutes >= watchMin) return 'WATCH';
  if (pessimisticMarginMinutes >= atRiskMin) return 'AT_RISK';
  return 'CRITICAL';
}

const SEVERITY_ORDER: Record<RiskLevel, number> = {
  UNKNOWN: -1,
  SAFE: 0,
  WATCH: 1,
  AT_RISK: 2,
  CRITICAL: 3,
  MISSED: 4,
};

function worstRiskLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
  return SEVERITY_ORDER[b] > SEVERITY_ORDER[a] ? b : a;
}

/**
 * Naive Train-A-only baseline (for side-by-side comparison in hero/replay demos).
 * Compares Train A's best arrival against Train B's SCHEDULED departure, ignoring Train B delays.
 * Kept strictly separate from the real engine's scheduled-only UNKNOWN rule.
 */
export function evaluateNaiveAOnly(params: {
  etaAMs: number;
  scheduledDepartureBMinsOrIso: string;
  requiredTransferMinutes: number;
}): { naiveAvailableMinutes?: number; naiveLevel?: RiskLevel } {
  const schedBMs = parseIsoMs(params.scheduledDepartureBMinsOrIso);
  if (schedBMs === undefined || !Number.isFinite(params.requiredTransferMinutes)) {
    return {};
  }
  const naiveAvailableMinutes = (schedBMs - params.etaAMs) / MS_PER_MINUTE;
  const naiveMargin = naiveAvailableMinutes - params.requiredTransferMinutes;
  return {
    naiveAvailableMinutes,
    naiveLevel: classifyMargin(naiveMargin),
  };
}

function checkDelayMismatch(
  scheduledIso: string | undefined,
  actualPoint: TimePoint | undefined,
  reportedDelayMinutes: number | undefined
): { delayMinutes?: number; mismatch: boolean } {
  if (!scheduledIso || !actualPoint) return { mismatch: false };
  const schedMs = parseIsoMs(scheduledIso);
  const actualMs = parseIsoMs(actualPoint.at);
  if (schedMs === undefined || actualMs === undefined) return { mismatch: false };

  const delayMinutes = (actualMs - schedMs) / MS_PER_MINUTE;
  if (
    typeof reportedDelayMinutes === 'number' &&
    Number.isFinite(reportedDelayMinutes) &&
    Math.abs(delayMinutes - reportedDelayMinutes) >= ENGINE_CONFIG.delayMismatchThresholdMinutes
  ) {
    return { delayMinutes, mismatch: true };
  }
  return { delayMinutes, mismatch: false };
}

function buildUnknown(
  evaluatedAt: string,
  dataLabel: DataLabel,
  reasons: ReasonCode[],
  extras: Partial<RiskEvaluation> = {}
): RiskEvaluation {
  return {
    level: 'UNKNOWN',
    reasons,
    dataLabel,
    evaluatedAt,
    stale:
      reasons.includes('STALE_DATA') ||
      reasons.includes('MISSING_SOURCE_FRESHNESS') ||
      reasons.includes('FUTURE_SOURCE_TIMESTAMP'),
    ...extras,
  };
}

function withSourceUpdatedAt(
  evaluation: RiskEvaluation,
  input: EvaluateInput
): RiskEvaluation {
  return {
    ...evaluation,
    sourceUpdatedAtA: input.trainA.sourceUpdatedAt,
    sourceUpdatedAtB: input.trainB.sourceUpdatedAt,
  };
}

/**
 * Pure, deterministic risk evaluator for a two-train connection at `interchangeStation`.
 * Preserves second-level precision (never rounds before classification).
 * Missing, stale, or scheduled-only information never yields SAFE.
 */
export function evaluate(input: EvaluateInput): RiskEvaluation {
  return withSourceUpdatedAt(evaluateCore(input), input);
}

function evaluateCore(input: EvaluateInput): RiskEvaluation {
  const mode = input.mode ?? 'live';
  const dataLabel = resolveDataLabel(input.trainA.label, input.trainB.label);
  const nowMs = parseIsoMs(input.now);
  if (nowMs === undefined) {
    return buildUnknown(input.now, dataLabel, ['STALE_DATA'], { stale: true });
  }

  // 1. Validate requiredTransferMinutes
  if (
    !Number.isFinite(input.requiredTransferMinutes) ||
    input.requiredTransferMinutes < ENGINE_CONFIG.minTransferMinutes ||
    input.requiredTransferMinutes > ENGINE_CONFIG.maxTransferMinutes
  ) {
    return buildUnknown(input.now, dataLabel, ['INVALID_TRANSFER_MINUTES']);
  }

  // 1b. Reject mixed data labels so LIVE/RECORDED/SIMULATED sources never mix silently
  if (input.trainA.label !== input.trainB.label) {
    return buildUnknown(input.now, dataLabel, ['MIXED_DATA_LABELS'], { stale: true });
  }

  const callA = findStationCall(input.trainA, input.interchangeStation);
  const callB = findStationCall(input.trainB, input.interchangeStation);

  const etaA = callA?.arrival;
  const etdB = callB?.departure;
  const etaAMs = parseIsoMs(etaA?.at);
  const etdBMs = parseIsoMs(etdB?.at);

  const naive =
    etaAMs !== undefined && callB?.scheduledDeparture
      ? evaluateNaiveAOnly({
          etaAMs,
          scheduledDepartureBMinsOrIso: callB.scheduledDeparture,
          requiredTransferMinutes: input.requiredTransferMinutes,
        })
      : {};

  // 2. Check cancellations / terminations
  const cancelReasons: ReasonCode[] = [];
  if (callA?.cancelled || callA?.terminated) cancelReasons.push('TRAIN_A_CANCELLED');
  if (callB?.cancelled || callB?.terminated) cancelReasons.push('TRAIN_B_CANCELLED');
  if (cancelReasons.length > 0) {
    return buildUnknown(input.now, dataLabel, cancelReasons, {
      etaA,
      etdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      ...naive,
    });
  }

  // 3. Check missing arrival/departure timestamps
  const missingReasons: ReasonCode[] = [];
  if (!etaA || etaAMs === undefined) missingReasons.push('MISSING_ARRIVAL_A');
  if (!etdB || etdBMs === undefined) missingReasons.push('MISSING_DEPARTURE_B');
  if (missingReasons.length > 0) {
    return buildUnknown(input.now, dataLabel, missingReasons, {
      etaA,
      etdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      ...naive,
    });
  }

  // Narrowed non-null after missing check
  const validEtaA = etaA!;
  const validEtdB = etdB!;
  const validEtaAMs = etaAMs!;
  const validEtdBMs = etdBMs!;

  // 4. Compute snapshot freshness (never infer freshness from fetchedAt or unreasonable future timestamps)
  const updatedAMs = parseIsoMs(input.trainA.sourceUpdatedAt);
  const updatedBMs = parseIsoMs(input.trainB.sourceUpdatedAt);
  const rawAgeMinutesA =
    updatedAMs !== undefined ? (nowMs - updatedAMs) / MS_PER_MINUTE : undefined;
  const rawAgeMinutesB =
    updatedBMs !== undefined ? (nowMs - updatedBMs) / MS_PER_MINUTE : undefined;
  const ageMinutesA =
    rawAgeMinutesA !== undefined ? Math.max(0, rawAgeMinutesA) : undefined;
  const ageMinutesB =
    rawAgeMinutesB !== undefined ? Math.max(0, rawAgeMinutesB) : undefined;

  const staleThreshold =
    input.staleThresholdMinutes ?? ENGINE_CONFIG.defaultStaleThresholdMinutes;
  const maxFutureSkew = ENGINE_CONFIG.maxFutureClockSkewMinutes;

  if (mode === 'live') {
    if (rawAgeMinutesA === undefined || rawAgeMinutesB === undefined) {
      return buildUnknown(input.now, dataLabel, ['MISSING_SOURCE_FRESHNESS'], {
        etaA: validEtaA,
        etdB: validEtdB,
        scheduledArrivalA: callA?.scheduledArrival,
        scheduledDepartureB: callB?.scheduledDeparture,
        ageMinutesA,
        ageMinutesB,
        stale: true,
        ...naive,
      });
    }

    if (rawAgeMinutesA < -maxFutureSkew || rawAgeMinutesB < -maxFutureSkew) {
      return buildUnknown(input.now, dataLabel, ['FUTURE_SOURCE_TIMESTAMP'], {
        etaA: validEtaA,
        etdB: validEtdB,
        scheduledArrivalA: callA?.scheduledArrival,
        scheduledDepartureB: callB?.scheduledDeparture,
        ageMinutesA,
        ageMinutesB,
        stale: true,
        ...naive,
      });
    }

    if (ageMinutesA! > staleThreshold || ageMinutesB! > staleThreshold) {
      return buildUnknown(input.now, dataLabel, ['STALE_DATA'], {
        etaA: validEtaA,
        etdB: validEtdB,
        scheduledArrivalA: callA?.scheduledArrival,
        scheduledDepartureB: callB?.scheduledDeparture,
        ageMinutesA,
        ageMinutesB,
        stale: true,
        ...naive,
      });
    }
  }

  // 5. Provenance gate: scheduled-only (or non-live) on either train -> UNKNOWN
  if (
    !isLiveTrackedProvenance(validEtaA.provenance) ||
    !isLiveTrackedProvenance(validEtdB.provenance)
  ) {
    return buildUnknown(input.now, dataLabel, ['NOT_TRACKED_YET'], {
      etaA: validEtaA,
      etdB: validEtdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      ageMinutesA,
      ageMinutesB,
      stale: false,
      ...naive,
    });
  }

  // 5a. Observed event timestamps cannot lie unreasonably in the future relative to evaluation time
  if (
    mode === 'live' &&
    ((validEtaA.provenance === 'observed' &&
      validEtaAMs > nowMs + maxFutureSkew * MS_PER_MINUTE) ||
      (validEtdB.provenance === 'observed' &&
        validEtdBMs > nowMs + maxFutureSkew * MS_PER_MINUTE))
  ) {
    return buildUnknown(input.now, dataLabel, ['INVALID_FUTURE_OBSERVED_EVENT'], {
      etaA: validEtaA,
      etdB: validEtdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      ageMinutesA,
      ageMinutesB,
      stale: false,
      ...naive,
    });
  }

  // 5b. Expired prediction gate (live mode): a predicted arrival or predicted departure
  // more than staleThreshold in the past without turning observed cannot be trusted.
  if (
    mode === 'live' &&
    ((validEtaA.provenance === 'predicted' &&
      nowMs - validEtaAMs > staleThreshold * MS_PER_MINUTE) ||
      (validEtdB.provenance === 'predicted' &&
        nowMs - validEtdBMs > staleThreshold * MS_PER_MINUTE))
  ) {
    return buildUnknown(input.now, dataLabel, ['EXPIRED_PREDICTION'], {
      etaA: validEtaA,
      etdB: validEtdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      ageMinutesA,
      ageMinutesB,
      stale: false,
      ...naive,
    });
  }

  // 6. Compute exact connection times and buffers (never round before classification)
  const connectionGapMinutes = (validEtdBMs - validEtaAMs) / MS_PER_MINUTE;
  const availableMinutes = connectionGapMinutes;
  const timeUntilDepartureMinutes = (validEtdBMs - nowMs) / MS_PER_MINUTE;
  const trainAObservedArrived =
    validEtaA.provenance === 'observed' && nowMs >= validEtaAMs;
  const elapsedSinceArrivalMinutes = trainAObservedArrived
    ? (nowMs - validEtaAMs) / MS_PER_MINUTE
    : undefined;

  const effectiveRequiredTransfer =
    mode === 'live' && input.transferCompleted === true ? 0 : input.requiredTransferMinutes;
  const marginMinutes = availableMinutes - effectiveRequiredTransfer;

  const tierBufferMinutes =
    (mode === 'live' && trainAObservedArrived
      ? 0
      : ENGINE_CONFIG.tierBufferMinutes[validEtaA.provenance]) +
    ENGINE_CONFIG.tierBufferMinutes[validEtdB.provenance];

  const minutesUntilEtaA = (validEtaAMs - nowMs) / MS_PER_MINUTE;
  const horizonBufferMinutes = Math.max(
    ENGINE_CONFIG.horizonBufferMinMinutes,
    Math.min(
      ENGINE_CONFIG.horizonBufferMaxMinutes,
      ENGINE_CONFIG.horizonBufferRate * minutesUntilEtaA
    )
  );

  const totalBufferMinutes = tierBufferMinutes + horizonBufferMinutes;
  const pessimisticMarginMinutes = marginMinutes - totalBufferMinutes;

  // 7. Collect diagnostic reasons
  const reasons: ReasonCode[] = [];
  const delayCheckA = checkDelayMismatch(
    callA?.scheduledArrival,
    validEtaA,
    callA?.reportedArrivalDelayMinutes ?? callA?.reportedDelayMinutes
  );
  const delayCheckB = checkDelayMismatch(
    callB?.scheduledDeparture,
    validEtdB,
    callB?.reportedDepartureDelayMinutes ?? callB?.reportedDelayMinutes
  );

  if (delayCheckA.mismatch || delayCheckB.mismatch) {
    reasons.push('DELAY_FIELD_MISMATCH');
  }

  const aLate = delayCheckA.delayMinutes !== undefined && delayCheckA.delayMinutes > 1;
  const bLate = delayCheckB.delayMinutes !== undefined && delayCheckB.delayMinutes > 1;
  const aEarly = delayCheckA.delayMinutes !== undefined && delayCheckA.delayMinutes < -1;

  if (aLate && bLate) {
    reasons.push('BOTH_TRAINS_DELAYED');
  } else {
    if (aLate) reasons.push('TRAIN_A_LATE');
    if (bLate) reasons.push('TRAIN_B_LATE');
  }
  if (aEarly) {
    reasons.push('TRAIN_A_EARLY');
  }

  const platformChangedA =
    Boolean(callA?.platform && callA?.scheduledPlatform && callA.platform !== callA.scheduledPlatform);
  const platformChangedB =
    Boolean(callB?.platform && callB?.scheduledPlatform && callB.platform !== callB.scheduledPlatform);
  if (platformChangedA || platformChangedB) {
    reasons.push('PLATFORM_CHANGED');
  }

  // 8. Determine MISSED_CONFIRMED vs MISSED_ESTIMATED vs B-departed outcome unknown vs transfer-state-aware risk level
  const bObservedDeparted = validEtdB.provenance === 'observed';
  const aObservedArrived = validEtaA.provenance === 'observed';
  const aFreshPredictedOrDerived =
    validEtaA.provenance === 'predicted' || validEtaA.provenance === 'derived';

  if (bObservedDeparted && (aObservedArrived || aFreshPredictedOrDerived) && validEtaAMs > validEtdBMs) {
    const missedCertainty = aObservedArrived ? ('CONFIRMED' as const) : ('ESTIMATED' as const);
    reasons.push(missedCertainty === 'CONFIRMED' ? 'MISSED_CONFIRMED' : 'MISSED_ESTIMATED');
    return {
      level: 'MISSED',
      missedCertainty,
      transferState: 'CONNECTING_DEPARTED',
      etaA: validEtaA,
      etdB: validEtdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      connectionGapMinutes,
      availableMinutes,
      timeUntilDepartureMinutes,
      elapsedSinceArrivalMinutes,
      marginMinutes,
      tierBufferMinutes,
      horizonBufferMinutes,
      totalBufferMinutes,
      pessimisticMarginMinutes,
      ...naive,
      reasons,
      dataLabel,
      evaluatedAt: input.now,
      ageMinutesA,
      ageMinutesB,
      stale: false,
    };
  }

  if (mode === 'live' && bObservedDeparted && nowMs >= validEtdBMs && validEtaAMs <= validEtdBMs) {
    reasons.push('B_DEPARTED_OUTCOME_UNKNOWN');
    return {
      level: 'UNKNOWN',
      transferState: 'CONNECTING_DEPARTED',
      etaA: validEtaA,
      etdB: validEtdB,
      scheduledArrivalA: callA?.scheduledArrival,
      scheduledDepartureB: callB?.scheduledDeparture,
      connectionGapMinutes,
      availableMinutes,
      timeUntilDepartureMinutes,
      elapsedSinceArrivalMinutes,
      marginMinutes,
      tierBufferMinutes,
      horizonBufferMinutes,
      totalBufferMinutes,
      pessimisticMarginMinutes,
      ...naive,
      reasons,
      dataLabel,
      evaluatedAt: input.now,
      ageMinutesA,
      ageMinutesB,
      stale: false,
    };
  }

  const transferState =
    mode === 'live' && trainAObservedArrived
      ? input.transferCompleted === true
        ? ('TRANSFER_CONFIRMED' as const)
        : ('ARRIVED_PROGRESS_UNKNOWN' as const)
      : ('BEFORE_ARRIVAL' as const);

  const gapLevel = classifyMargin(pessimisticMarginMinutes);
  let level: RiskLevel = gapLevel;

  if (transferState === 'ARRIVED_PROGRESS_UNKNOWN') {
    // Remaining departure window after uncertainty buffer, without assuming transfer is complete
    const pessimisticTimeLeft = timeUntilDepartureMinutes - totalBufferMinutes;
    const departureWindowLevel = classifyMargin(pessimisticTimeLeft);
    level = worstRiskLevel(gapLevel, departureWindowLevel);
    if (departureWindowLevel !== 'SAFE' || timeUntilDepartureMinutes < ENGINE_CONFIG.thresholdsMinutes.safeMin) {
      reasons.push('TRANSFER_PROGRESS_UNKNOWN');
    }
  } else if (transferState === 'TRANSFER_CONFIRMED') {
    const pessimisticTimeLeft = timeUntilDepartureMinutes - totalBufferMinutes;
    level = classifyMargin(pessimisticTimeLeft);
  } else if (mode === 'live' && timeUntilDepartureMinutes < 0) {
    // Unconfirmed predicted/derived departure has already passed without observed departure
    level = 'CRITICAL';
  }

  if (level === 'SAFE') reasons.push('SAFE_MARGIN');
  else if (level === 'WATCH') reasons.push('WATCH_BUFFER_TIGHT');
  else if (level === 'AT_RISK') reasons.push('AT_RISK_MARGIN_TIGHT');
  else if (level === 'CRITICAL') reasons.push('CRITICAL_MARGIN_NEGATIVE');

  return {
    level,
    transferState,
    etaA: validEtaA,
    etdB: validEtdB,
    scheduledArrivalA: callA?.scheduledArrival,
    scheduledDepartureB: callB?.scheduledDeparture,
    connectionGapMinutes,
    availableMinutes,
    timeUntilDepartureMinutes,
    elapsedSinceArrivalMinutes,
    marginMinutes,
    tierBufferMinutes,
    horizonBufferMinutes,
    totalBufferMinutes,
    pessimisticMarginMinutes,
    ...naive,
    reasons,
    dataLabel,
    evaluatedAt: input.now,
    ageMinutesA,
    ageMinutesB,
    stale: false,
  };
}
