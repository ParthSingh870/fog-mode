import type { JourneyStatus, MissedCertainty, RiskLevel } from '../types';

export const POLLING_CONFIG = {
  /** Base polling intervals (minutes) by time-to-interchange bucket */
  overThreeHoursMinutes: 60,
  oneToThreeHoursMinutes: 30,
  thirtyToSixtyMinutes: 15,
  underThirtyMinutes: 10,
  highRiskOrCloseMinutes: 5,

  /** Exact non-overlapping boundaries (minutes until interchange) */
  overThreeHoursBoundary: 180,
  oneHourBoundary: 60,
  thirtyMinutesBoundary: 30,
  veryCloseBoundary: 15,

  /** Double polling interval when usable budget drops below 25% of effective limit */
  lowBudgetRatioThreshold: 0.25,
} as const;

export interface ComputePollingInput {
  nowIso: string;
  interchangeTargetIso?: string;
  riskLevel: RiskLevel;
  missedCertainty?: MissedCertainty;
  journeyStatus: JourneyStatus;
  usableRemaining?: number;
  effectiveLimit?: number;
}

export interface PollingScheduleResult {
  shouldMonitor: boolean;
  baseIntervalMinutes: number | null;
  intervalMinutes: number | null;
  doubledForLowBudget: boolean;
  nextCheckAt?: string;
}

function addMinutesIst(baseMs: number, minutes: number): string {
  const istMs = baseMs + minutes * 60_000 + 5.5 * 60 * 60 * 1000;
  const d = new Date(istMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+05:30`
  );
}

/**
 * Pure, deterministic adaptive polling schedule calculator.
 *
 * Non-overlapping time-to-interchange boundaries (minutes until interchange):
 * - High risk (`AT_RISK` or `CRITICAL`) or `< 15 min` -> 5 min
 * - `15 <= t < 30 min` -> 10 min
 * - `30 <= t <= 60 min` -> 15 min
 * - `60 < t <= 180 min` -> 30 min
 * - `t > 180 min` -> 60 min
 *
 * Doubles the interval when usable remaining budget is strictly below 25% of effectiveLimit.
 * Stops monitoring (`shouldMonitor: false`) when journey is completed/stopped or MISSED.
 */
export function computeAdaptivePolling(input: ComputePollingInput): PollingScheduleResult {
  const isConfirmedMissed =
    input.riskLevel === 'MISSED' && input.missedCertainty !== 'ESTIMATED';

  if (input.journeyStatus !== 'ACTIVE' || isConfirmedMissed) {
    return {
      shouldMonitor: false,
      baseIntervalMinutes: null,
      intervalMinutes: null,
      doubledForLowBudget: false,
    };
  }

  const nowMs = Date.parse(input.nowIso);
  if (Number.isNaN(nowMs)) {
    throw new Error(`Invalid nowIso for adaptive polling: "${input.nowIso}"`);
  }

  let baseIntervalMinutes: number = POLLING_CONFIG.thirtyToSixtyMinutes;

  if (
    input.riskLevel === 'AT_RISK' ||
    input.riskLevel === 'CRITICAL' ||
    (input.riskLevel === 'MISSED' && input.missedCertainty === 'ESTIMATED')
  ) {
    baseIntervalMinutes = POLLING_CONFIG.highRiskOrCloseMinutes;
  } else if (input.interchangeTargetIso) {
    const targetMs = Date.parse(input.interchangeTargetIso);
    if (!Number.isNaN(targetMs)) {
      const minutesUntil = (targetMs - nowMs) / 60_000;
      if (minutesUntil < POLLING_CONFIG.veryCloseBoundary) {
        baseIntervalMinutes = POLLING_CONFIG.highRiskOrCloseMinutes;
      } else if (minutesUntil < POLLING_CONFIG.thirtyMinutesBoundary) {
        baseIntervalMinutes = POLLING_CONFIG.underThirtyMinutes;
      } else if (minutesUntil <= POLLING_CONFIG.oneHourBoundary) {
        baseIntervalMinutes = POLLING_CONFIG.thirtyToSixtyMinutes;
      } else if (minutesUntil <= POLLING_CONFIG.overThreeHoursBoundary) {
        baseIntervalMinutes = POLLING_CONFIG.oneToThreeHoursMinutes;
      } else {
        baseIntervalMinutes = POLLING_CONFIG.overThreeHoursMinutes;
      }
    }
  }

  const isLowBudget =
    typeof input.effectiveLimit === 'number' &&
    typeof input.usableRemaining === 'number' &&
    (input.effectiveLimit <= 0 ||
      input.usableRemaining / input.effectiveLimit < POLLING_CONFIG.lowBudgetRatioThreshold);

  const intervalMinutes = isLowBudget ? baseIntervalMinutes * 2 : baseIntervalMinutes;

  return {
    shouldMonitor: true,
    baseIntervalMinutes,
    intervalMinutes,
    doubledForLowBudget: isLowBudget,
    nextCheckAt: addMinutesIst(nowMs, intervalMinutes),
  };
}
