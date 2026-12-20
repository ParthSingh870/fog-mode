import type {
  AckRecord,
  AlertState,
  JourneyStatus,
  PolicyDecision,
  RiskEvaluation,
  RiskLevel,
} from '../types';
import { POLICY_CONFIG, type PolicyConfig } from './policyConfig';

export interface DecideInput {
  previousState: AlertState;
  evaluation: RiskEvaluation;
  sourceUpdatedAtA?: string;
  sourceUpdatedAtB?: string;
  now: string;
  journeyStatus: JourneyStatus;
  journeyCreatedAt: string;
  scheduledArrivalA?: string;
  scheduledDepartureB?: string;
  expectedDepartureB?: string;
  interchangeTargetIso?: string;
  /** Authoritative ACK record kept separate from Journey META */
  ack?: AckRecord | null;
  /** True when at least one non-UNKNOWN episode alert was actually delivered on the channel */
  hasDeliveredAlertInEpisode?: boolean;
  /** True when a CRITICAL or AT_RISK warning in the current warning cycle was delivered on channel */
  hasDeliveredActionableAlertInEpisode?: boolean;
  /** Timestamp of the delivered CRITICAL escalation in the active episode (anchors reminders) */
  criticalDeliveredAt?: string;
  config?: Partial<PolicyConfig>;
}

const SEVERITY: Record<RiskLevel, number> = {
  UNKNOWN: -1,
  SAFE: 0,
  WATCH: 1,
  AT_RISK: 2,
  CRITICAL: 3,
  MISSED: 4,
};

function parseMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? undefined : ms;
}

function toUtcOrUndefined(iso: string | undefined): string | undefined {
  const ms = parseMs(iso);
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

function cloneAlertState(state: AlertState): AlertState {
  return {
    ...state,
    lastCooldownByLevel: state.lastCooldownByLevel ? { ...state.lastCooldownByLevel } : undefined,
  };
}

function isAckedForLevel(
  level: RiskLevel,
  ack: AckRecord | null | undefined,
  episodeId: string | undefined
): boolean {
  if (!ack || !episodeId) return false;
  if (ack.ackedEpisodeId && ack.ackedEpisodeId !== episodeId) {
    return false;
  }
  return SEVERITY[ack.ackedLevel] >= SEVERITY[level];
}

function computeMonitoringDeadlineMs(
  input: DecideInput,
  cfg: PolicyConfig
): number | undefined {
  const createdMs = parseMs(input.journeyCreatedAt);
  const absCapMs =
    createdMs !== undefined
      ? createdMs + cfg.absoluteFallbackMonitoringHours * 3600_000
      : undefined;

  const schedDepMs = parseMs(input.scheduledDepartureB ?? input.evaluation.scheduledDepartureB);
  const rawExpDepMs = !input.evaluation.stale
    ? parseMs(input.expectedDepartureB ?? input.evaluation.etdB?.at)
    : undefined;

  let boundedExpMs = rawExpDepMs;
  if (schedDepMs !== undefined && rawExpDepMs !== undefined) {
    const maxAllowedExp = schedDepMs + cfg.maxPredictionExtensionMinutes * 60_000;
    boundedExpMs = Math.min(rawExpDepMs, maxAllowedExp);
  }

  let baseDepMs: number | undefined;
  if (schedDepMs !== undefined && boundedExpMs !== undefined) {
    baseDepMs = Math.max(schedDepMs, boundedExpMs);
  } else {
    baseDepMs = schedDepMs ?? boundedExpMs;
  }

  if (baseDepMs === undefined) {
    return absCapMs;
  }

  const extMs = baseDepMs + cfg.maxMonitoringWindowAfterDepartureMinutes * 60_000;
  return absCapMs !== undefined ? Math.min(extMs, absCapMs) : extMs;
}

function clearPendingCounts(state: AlertState): void {
  state.pendingLevel = undefined;
  state.pendingCount = 0;
  state.pendingWatchCount = 0;
  state.pendingAtRiskCount = 0;
  state.pendingRecoveryLevel = undefined;
  state.pendingRecoveryCount = 0;
}

function ensureEpisode(state: AlertState): string {
  if (state.episodeActive && state.episodeId) {
    return state.episodeId;
  }
  const nextSeq = (state.episodeSeq ?? 0) + 1;
  state.episodeSeq = nextSeq;
  state.episodeId = `ep_${nextSeq}`;
  state.episodeActive = true;
  state.escalationSeq = 0;
  state.channelNotifiedInEpisode = false;
  state.actionableWarningNotifiedInEpisode = false;
  state.actionableWarningSeq = 0;
  state.lastImprovementActionableSeq = undefined;
  state.lastImprovementEscalationSeq = undefined;
  state.lastImprovementAt = undefined;
  state.improvementSeq = 0;
  state.missedEstimatedNotifiedInEpisode = false;
  state.missedConfirmedNotifiedInEpisode = false;
  state.reminders = 0;
  state.lastReminderAt = undefined;
  state.lastCooldownByLevel = undefined;
  return state.episodeId;
}

function isSameLevelCooldownActive(
  state: AlertState,
  level: RiskLevel,
  nowMs: number,
  cfg: PolicyConfig
): boolean {
  const prevAt = state.lastCooldownByLevel?.[level];
  const prevMs = parseMs(prevAt);
  if (prevMs === undefined) return false;
  return nowMs - prevMs < cfg.cooldownMinutes * 60_000;
}

function recordLevelCooldown(state: AlertState, level: RiskLevel, nowIso: string): void {
  state.lastCooldownByLevel = {
    ...(state.lastCooldownByLevel ?? {}),
    [level]: nowIso,
  };
}

function isUnknownCooldownActive(
  state: AlertState,
  nowMs: number,
  cfg: PolicyConfig
): boolean {
  const prevAt = state.lastUnknownNotifiedAt ?? state.lastCooldownByLevel?.UNKNOWN;
  const prevMs = parseMs(prevAt);
  if (prevMs === undefined) return false;
  return nowMs - prevMs < cfg.unknownCooldownMinutes * 60_000;
}

/**
 * Pure deterministic alert policy ("WHEN to notify" vs "what is the risk").
 * Zero I/O, zero Date.now(), zero randomness, zero external SDK imports.
 */
export function decide(input: DecideInput): PolicyDecision {
  const cfg: PolicyConfig = { ...POLICY_CONFIG, ...input.config };
  const prev = input.previousState;
  const next = cloneAlertState(prev);
  const nowMs = parseMs(input.now);
  if (nowMs === undefined) {
    throw new Error(`Invalid now timestamp passed to decide(): "${input.now}"`);
  }

  // Never generate new notifications for non-ACTIVE journeys
  if (input.journeyStatus !== 'ACTIVE') {
    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'JOURNEY_NOT_ACTIVE',
      isFreshUpdate: false,
      nextState: next,
    };
  }

  const ev = input.evaluation;
  const srcA = toUtcOrUndefined(input.sourceUpdatedAtA ?? ev.sourceUpdatedAtA);
  const srcB = toUtcOrUndefined(input.sourceUpdatedAtB ?? ev.sourceUpdatedAtB);
  const prevSrcAMs = parseMs(prev.lastSourceUpdatedAtA);
  const prevSrcBMs = parseMs(prev.lastSourceUpdatedAtB);
  const srcAMs = parseMs(srcA);
  const srcBMs = parseMs(srcB);

  let isFreshUpdate = false;
  if (!ev.stale && srcAMs !== undefined && srcBMs !== undefined) {
    if (prevSrcAMs === undefined || prevSrcBMs === undefined) {
      isFreshUpdate = true;
    } else if (srcAMs >= prevSrcAMs && srcBMs >= prevSrcBMs) {
      isFreshUpdate = srcAMs > prevSrcAMs || srcBMs > prevSrcBMs;
    }
  }

  if (isFreshUpdate && srcA && srcB) {
    next.lastSourceUpdatedAtA = srcA;
    next.lastSourceUpdatedAtB = srcB;
    next.lastFreshKey = `${srcA}|${srcB}`;
  }

  const hasDeliveredInEpisode =
    Boolean(input.hasDeliveredAlertInEpisode) || Boolean(prev.channelNotifiedInEpisode);
  if (hasDeliveredInEpisode) {
    next.channelNotifiedInEpisode = true;
  }

  // 1. Confirmed MISSED always resolves immediately and bypasses ACK & cooldown
  if (ev.level === 'MISSED' && ev.missedCertainty === 'CONFIRMED') {
    clearPendingCounts(next);
    next.unknownNoticeActive = false;
    next.confirmedLevel = 'MISSED';
    const ep = ensureEpisode(next);
    if (!prev.missedConfirmedNotifiedInEpisode) {
      next.missedConfirmedNotifiedInEpisode = true;
      next.lastNotifiedLevel = 'MISSED';
      next.lastNotifiedAt = input.now;
      next.reminders = 0;
      recordLevelCooldown(next, 'MISSED', input.now);
      return {
        action: 'NOTIFY',
        shouldNotify: true,
        alertKind: 'MISSED_CONFIRMED',
        notifyLevel: 'MISSED',
        episodeKey: ep,
        notificationKey: `MISSED_CONFIRMED:${ep}:MISSED`,
        reason: 'MISSED_CONFIRMED_IMMEDIATE',
        isFreshUpdate,
        nextState: next,
        closeStatus: 'RESOLVED_MISSED_CONFIRMED',
      };
    }

    return {
      action: 'CLOSE_BY_DATA',
      shouldNotify: false,
      episodeKey: ep,
      reason: 'MISSED_CONFIRMED_ALREADY_NOTIFIED',
      isFreshUpdate,
      nextState: next,
      closeStatus: 'RESOLVED_MISSED_CONFIRMED',
    };
  }

  // 2. Check maximum monitoring window deadline (COMPLETED_OUTCOME_UNKNOWN)
  const deadlineMs = computeMonitoringDeadlineMs(input, cfg);
  if (deadlineMs !== undefined && nowMs >= deadlineMs) {
    clearPendingCounts(next);
    next.episodeActive = false;
    return {
      action: 'CLOSE_BY_DATA',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'MONITORING_WINDOW_EXPIRED',
      isFreshUpdate,
      nextState: next,
      closeStatus: 'COMPLETED_OUTCOME_UNKNOWN',
    };
  }

  // 3. Handle UNKNOWN / stale / missing data cleanly without losing confirmedLevel
  if (ev.level === 'UNKNOWN') {
    clearPendingCounts(next);
    // Preserve previous confirmedLevel; never treat UNKNOWN as recovery
    next.confirmedLevel = prev.confirmedLevel;

    if (ev.reasons.includes('B_DEPARTED_OUTCOME_UNKNOWN')) {
      if (prev.departureOutcomeUnknownNotified) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: prev.episodeId,
          reason: 'DEPARTURE_OUTCOME_UNKNOWN_ALREADY_NOTIFIED',
          isFreshUpdate: false,
          nextState: next,
        };
      }

      const nextUnknownSeq = (prev.unknownNoticeSeq ?? 0) + 1;
      next.unknownNoticeSeq = nextUnknownSeq;
      next.unknownNoticeActive = true;
      next.departureOutcomeUnknownNotified = true;
      next.staleNotified = true;
      next.lastUnknownNotifiedAt = input.now;
      const scope = prev.episodeId ?? 'pre';
      return {
        action: 'NOTIFY_STALE',
        shouldNotify: true,
        alertKind: 'UNKNOWN_NOTICE',
        notifyLevel: 'UNKNOWN',
        episodeKey: prev.episodeId ?? scope,
        notificationKey: `UNKNOWN:${scope}:${nextUnknownSeq}`,
        reason: 'B_DEPARTED_OUTCOME_UNKNOWN',
        isFreshUpdate: false,
        nextState: next,
      };
    }

    const targetIso = input.interchangeTargetIso ?? ev.etaA?.at ?? input.scheduledArrivalA;
    const targetMs = parseMs(targetIso);
    const minsUntilInterchange =
      targetMs !== undefined ? (targetMs - nowMs) / 60_000 : Number.POSITIVE_INFINITY;
    const qualifiesUnknownNotice =
      SEVERITY[prev.confirmedLevel] >= SEVERITY.WATCH ||
      minsUntilInterchange < cfg.unknownNoticeInterchangeWindowMinutes;

    if (!prev.unknownNoticeActive && qualifiesUnknownNotice) {
      // Suppress repeat outage notices inside dedicated UNKNOWN cooldown without marking the new
      // outage notified, so a prolonged new outage becomes eligible once cooldown expires.
      if (isUnknownCooldownActive(prev, nowMs, cfg)) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: prev.episodeId,
          reason: 'UNKNOWN_COOLDOWN_ACTIVE',
          isFreshUpdate: false,
          nextState: next,
        };
      }
      const nextUnknownSeq = (prev.unknownNoticeSeq ?? 0) + 1;
      next.unknownNoticeSeq = nextUnknownSeq;
      next.unknownNoticeActive = true;
      next.staleNotified = true;
      next.lastUnknownNotifiedAt = input.now;
      const scope = prev.episodeId ?? 'pre';
      return {
        action: 'NOTIFY_STALE',
        shouldNotify: true,
        alertKind: 'UNKNOWN_NOTICE',
        notifyLevel: 'UNKNOWN',
        episodeKey: prev.episodeId ?? scope,
        notificationKey: `UNKNOWN:${scope}:${nextUnknownSeq}`,
        reason: 'ENTERED_UNKNOWN_HIGH_RISK_OR_NEAR_INTERCHANGE',
        isFreshUpdate: false,
        nextState: next,
      };
    }

    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: prev.unknownNoticeActive
        ? 'UNKNOWN_NOTICE_ALREADY_SENT'
        : 'UNKNOWN_LOW_RISK_FAR_INTERCHANGE',
      isFreshUpdate: false,
      nextState: next,
    };
  }

  // Trustworthy non-UNKNOWN data clears active UNKNOWN gate
  if (!ev.stale) {
    next.unknownNoticeActive = false;
    next.staleNotified = false;
  }

  // 4. Handle disproved MISSED_ESTIMATED only when fresh non-stale evidence shows connecting train is NOT missed
  if (prev.missedEstimatedNotifiedInEpisode && ev.level !== 'MISSED') {
    if (ev.stale || !isFreshUpdate) {
      next.unknownNoticeActive = prev.unknownNoticeActive;
      next.staleNotified = prev.staleNotified;
      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: prev.episodeId,
        reason: 'CACHED_READ_NO_CLEARANCE',
        isFreshUpdate: false,
        nextState: next,
      };
    }

    const ep = ensureEpisode(next);
    const nextEsc = (next.escalationSeq ?? 0) + 1;
    next.escalationSeq = nextEsc;
    next.missedEstimatedNotifiedInEpisode = false;
    next.confirmedLevel = ev.level;
    clearPendingCounts(next);
    if (ev.level === 'SAFE') {
      next.episodeActive = false;
      next.channelNotifiedInEpisode = false;
      next.reminders = 0;
      next.lastReminderAt = undefined;
    }
    return {
      action: 'NOTIFY_RECOVERY',
      shouldNotify: true,
      alertKind: 'ESTIMATED_MISSED_CLEARED',
      notifyLevel: ev.level,
      episodeKey: ep,
      notificationKey: `ESTIMATED_MISSED_CLEARED:${ep}:${ev.level}:${nextEsc}`,
      reason: 'ESTIMATED_MISSED_DISPROVED_BY_FRESH_DATA',
      isFreshUpdate,
      nextState: next,
    };
  }

  // 5. Handle MISSED_ESTIMATED (immediate cautious alert on fresh non-stale evidence; keeps journey ACTIVE)
  if (ev.level === 'MISSED' && ev.missedCertainty === 'ESTIMATED') {
    if (ev.stale || !isFreshUpdate) {
      next.unknownNoticeActive = prev.unknownNoticeActive;
      next.staleNotified = prev.staleNotified;
      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: prev.episodeId,
        reason: prev.missedEstimatedNotifiedInEpisode
          ? 'ESTIMATED_MISSED_ALREADY_NOTIFIED'
          : 'CACHED_READ_NO_ESTIMATED_MISS',
        isFreshUpdate: false,
        nextState: next,
      };
    }

    clearPendingCounts(next);
    const ep = ensureEpisode(next);
    next.confirmedLevel = 'MISSED';

    if (prev.missedEstimatedNotifiedInEpisode) {
      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: ep,
        reason: 'ESTIMATED_MISSED_ALREADY_NOTIFIED',
        isFreshUpdate,
        nextState: next,
      };
    }

    if (isAckedForLevel('MISSED', input.ack, ep)) {
      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: ep,
        reason: 'ESTIMATED_MISSED_SUPPRESSED_BY_ACK',
        isFreshUpdate,
        nextState: next,
      };
    }

    next.missedEstimatedNotifiedInEpisode = true;
    next.lastNotifiedLevel = 'MISSED';
    next.lastNotifiedAt = input.now;
    recordLevelCooldown(next, 'MISSED', input.now);
    return {
      action: 'NOTIFY',
      shouldNotify: true,
      alertKind: 'MISSED_ESTIMATED',
      notifyLevel: 'MISSED',
      episodeKey: ep,
      notificationKey: `MISSED_ESTIMATED:${ep}:MISSED`,
      reason: 'MISSED_ESTIMATED_IMMEDIATE',
      isFreshUpdate,
      nextState: next,
    };
  }

  const evalSev = SEVERITY[ev.level];
  const confSev = SEVERITY[prev.confirmedLevel];

  // Baseline transition from initial UNKNOWN to SAFE never opens an episode or increments watch count
  if (prev.confirmedLevel === 'UNKNOWN' && ev.level === 'SAFE') {
    clearPendingCounts(next);
    next.confirmedLevel = 'SAFE';
    next.pendingRecoveryLevel = undefined;
    next.pendingRecoveryCount = 0;
    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'INITIAL_BASELINE_SAFE',
      isFreshUpdate,
      nextState: next,
    };
  }

  // 6. Escalation path (curr > confirmed)
  if (evalSev > confSev) {
    next.pendingRecoveryLevel = undefined;
    next.pendingRecoveryCount = 0;

    // 6a. CRITICAL escalates immediately (even on time-driven evaluation without freshKey change)
    if (ev.level === 'CRITICAL') {
      clearPendingCounts(next);
      const ep = ensureEpisode(next);
      const nextEsc = (next.escalationSeq ?? 0) + 1;
      next.escalationSeq = nextEsc;
      next.confirmedLevel = 'CRITICAL';

      if (isAckedForLevel('CRITICAL', input.ack, ep)) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'CRITICAL_SUPPRESSED_BY_ACK',
          isFreshUpdate,
          nextState: next,
        };
      }

      next.lastNotifiedLevel = 'CRITICAL';
      next.lastNotifiedAt = input.now;
      next.actionableWarningNotifiedInEpisode = true;
      next.actionableWarningSeq = (prev.actionableWarningSeq ?? 0) + 1;
      recordLevelCooldown(next, 'CRITICAL', input.now);
      return {
        action: 'NOTIFY',
        shouldNotify: true,
        alertKind: 'ESCALATION',
        notifyLevel: 'CRITICAL',
        episodeKey: ep,
        notificationKey: `ESCALATION:${ep}:CRITICAL:${nextEsc}`,
        reason: isFreshUpdate ? 'CRITICAL_IMMEDIATE_ESCALATION' : 'CRITICAL_TIME_BASED_ESCALATION',
        isFreshUpdate,
        nextState: next,
      };
    }

    // 6b. WATCH or AT_RISK require 2 consecutive fresh evaluations at or above that level
    if (!isFreshUpdate) {
      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: prev.episodeId,
        reason: 'CACHED_READ_NO_CONFIRMATION',
        isFreshUpdate: false,
        nextState: next,
      };
    }

    const nextWatchCount =
      (ev.level === 'WATCH' || ev.level === 'AT_RISK') && confSev < SEVERITY.WATCH
        ? (prev.pendingWatchCount ?? 0) + 1
        : 0;
    const nextAtRiskCount =
      ev.level === 'AT_RISK' ? (prev.pendingAtRiskCount ?? 0) + 1 : 0;

    // Confirm AT_RISK only with 2 consecutive fresh AT_RISK evaluations (never counting prior WATCH)
    if (ev.level === 'AT_RISK' && nextAtRiskCount >= cfg.atRiskConfirmationsRequired) {
      clearPendingCounts(next);
      const ep = ensureEpisode(next);
      const nextEsc = (next.escalationSeq ?? 0) + 1;
      next.escalationSeq = nextEsc;
      next.confirmedLevel = 'AT_RISK';

      if (isAckedForLevel('AT_RISK', input.ack, ep)) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'AT_RISK_CONFIRMED_SUPPRESSED_BY_ACK',
          isFreshUpdate: true,
          nextState: next,
        };
      }

      if (
        prev.lastNotifiedLevel === 'AT_RISK' &&
        isSameLevelCooldownActive(prev, 'AT_RISK', nowMs, cfg)
      ) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'AT_RISK_COOLDOWN_ACTIVE',
          isFreshUpdate: true,
          nextState: next,
        };
      }

      next.lastNotifiedLevel = 'AT_RISK';
      next.lastNotifiedAt = input.now;
      next.actionableWarningNotifiedInEpisode = true;
      next.actionableWarningSeq = (prev.actionableWarningSeq ?? 0) + 1;
      recordLevelCooldown(next, 'AT_RISK', input.now);
      return {
        action: 'NOTIFY',
        shouldNotify: true,
        alertKind: 'ESCALATION',
        notifyLevel: 'AT_RISK',
        episodeKey: ep,
        notificationKey: `ESCALATION:${ep}:AT_RISK:${nextEsc}`,
        reason: 'AT_RISK_TWO_FRESH_CONFIRMATIONS',
        isFreshUpdate: true,
        nextState: next,
      };
    }

    // Confirm WATCH if 2 consecutive fresh evaluations were WATCH or higher
    if (confSev < SEVERITY.WATCH && nextWatchCount >= cfg.watchConfirmationsRequired) {
      const ep = ensureEpisode(next);
      const nextEsc = (next.escalationSeq ?? 0) + 1;
      next.escalationSeq = nextEsc;
      next.confirmedLevel = 'WATCH';
      next.pendingWatchCount = 0;
      next.pendingAtRiskCount = nextAtRiskCount; // Preserves count=1 if tick 2 was AT_RISK!
      next.pendingLevel = nextAtRiskCount > 0 ? 'AT_RISK' : undefined;
      next.pendingCount = nextAtRiskCount;

      if (isAckedForLevel('WATCH', input.ack, ep)) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'WATCH_CONFIRMED_SUPPRESSED_BY_ACK',
          isFreshUpdate: true,
          nextState: next,
        };
      }

      if (
        prev.lastNotifiedLevel === 'WATCH' &&
        isSameLevelCooldownActive(prev, 'WATCH', nowMs, cfg)
      ) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'WATCH_COOLDOWN_ACTIVE',
          isFreshUpdate: true,
          nextState: next,
        };
      }

      next.lastNotifiedLevel = 'WATCH';
      next.lastNotifiedAt = input.now;
      recordLevelCooldown(next, 'WATCH', input.now);
      return {
        action: 'NOTIFY',
        shouldNotify: true,
        alertKind: 'ESCALATION',
        notifyLevel: 'WATCH',
        episodeKey: ep,
        notificationKey: `ESCALATION:${ep}:WATCH:${nextEsc}`,
        reason:
          ev.level === 'AT_RISK'
            ? 'WATCH_CONFIRMED_WITH_AT_RISK_SECOND_TICK'
            : 'WATCH_TWO_FRESH_CONFIRMATIONS',
        isFreshUpdate: true,
        nextState: next,
      };
    }

    // Still awaiting 2nd confirmation
    next.pendingWatchCount = nextWatchCount;
    next.pendingAtRiskCount = nextAtRiskCount;
    next.pendingLevel = ev.level;
    next.pendingCount = ev.level === 'AT_RISK' ? nextAtRiskCount : nextWatchCount;
    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'AWAITING_SECOND_FRESH_CONFIRMATION',
      isFreshUpdate: true,
      nextState: next,
    };
  }

  // 7. Continued same confirmed severity (curr === confirmed)
  if (evalSev === confSev) {
    next.pendingRecoveryLevel = undefined;
    next.pendingRecoveryCount = 0;

    if (ev.level === 'SAFE') {
      clearPendingCounts(next);
      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: prev.episodeId,
        reason: 'STEADY_SAFE',
        isFreshUpdate,
        nextState: next,
      };
    }

    if (ev.level === 'WATCH') {
      next.pendingAtRiskCount = 0;
      next.pendingLevel = undefined;
      next.pendingCount = 0;
    }

    // Reminders apply ONLY to unacknowledged active CRITICAL with delivered original alert
    if (ev.level === 'CRITICAL') {
      const ep = prev.episodeId ?? 'ep_1';
      if (isAckedForLevel('CRITICAL', input.ack, ep)) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'CRITICAL_REMINDER_SUPPRESSED_BY_ACK',
          isFreshUpdate,
          nextState: next,
        };
      }

      if (!input.criticalDeliveredAt) {
        return {
          action: 'NONE',
          shouldNotify: false,
          episodeKey: ep,
          reason: 'REMINDER_WAITING_FOR_ORIGINAL_DELIVERY',
          isFreshUpdate,
          nextState: next,
        };
      }

      const anchorIso = input.criticalDeliveredAt;
      const anchorMs = parseMs(anchorIso);
      if (anchorMs !== undefined && prev.reminders < cfg.maxCriticalRemindersPerEpisode) {
        const elapsedMinutes = (nowMs - anchorMs) / 60_000;
        if (prev.reminders === 0 && elapsedMinutes >= cfg.firstCriticalReminderMinutes) {
          next.reminders = 1;
          next.lastReminderAt = input.now;
          next.actionableWarningNotifiedInEpisode = true;
          next.actionableWarningSeq = Math.max(prev.actionableWarningSeq ?? 0, 1);
          return {
            action: 'REMIND_CRITICAL',
            shouldNotify: true,
            alertKind: 'REMINDER',
            notifyLevel: 'CRITICAL',
            episodeKey: ep,
            notificationKey: `REMINDER:${ep}:CRITICAL:1`,
            reminderNumber: 1,
            reason: 'CRITICAL_REMINDER_1',
            isFreshUpdate,
            nextState: next,
          };
        }
        if (prev.reminders === 1 && elapsedMinutes >= cfg.secondCriticalReminderMinutes) {
          next.reminders = 2;
          next.lastReminderAt = input.now;
          next.actionableWarningNotifiedInEpisode = true;
          next.actionableWarningSeq = Math.max(prev.actionableWarningSeq ?? 0, 1);
          return {
            action: 'REMIND_CRITICAL',
            shouldNotify: true,
            alertKind: 'REMINDER',
            notifyLevel: 'CRITICAL',
            episodeKey: ep,
            notificationKey: `REMINDER:${ep}:CRITICAL:2`,
            reminderNumber: 2,
            reason: 'CRITICAL_REMINDER_2',
            isFreshUpdate,
            nextState: next,
          };
        }
      }

      return {
        action: 'NONE',
        shouldNotify: false,
        episodeKey: ep,
        reason:
          prev.reminders >= cfg.maxCriticalRemindersPerEpisode
            ? 'CRITICAL_REMINDERS_EXHAUSTED'
            : 'CRITICAL_PERSISTING',
        isFreshUpdate,
        nextState: next,
      };
    }

    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: `STEADY_${ev.level}`,
      isFreshUpdate,
      nextState: next,
    };
  }

  // 8. Downward recovery / step-down (curr < confirmed): always requires 2 consecutive fresh evaluations
  next.pendingWatchCount = 0;
  next.pendingAtRiskCount = 0;
  next.pendingLevel = undefined;
  next.pendingCount = 0;

  if (!isFreshUpdate) {
    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'CACHED_READ_NO_RECOVERY',
      isFreshUpdate: false,
      nextState: next,
    };
  }

  const prevRecTarget = prev.pendingRecoveryLevel;
  const worstRecoveryTarget =
    prevRecTarget && SEVERITY[prevRecTarget] > SEVERITY[ev.level]
      ? prevRecTarget
      : ev.level;
  const nextRecCount = (prev.pendingRecoveryCount ?? 0) + 1;

  if (nextRecCount < cfg.recoveryConfirmationsRequired) {
    next.pendingRecoveryLevel = worstRecoveryTarget;
    next.pendingRecoveryCount = nextRecCount;
    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'AWAITING_RECOVERY_CONFIRMATION',
      isFreshUpdate: true,
      nextState: next,
    };
  }

  // Confirmed downward transition after 2 consecutive fresh evaluations
  next.pendingRecoveryLevel = undefined;
  next.pendingRecoveryCount = 0;
  next.confirmedLevel = worstRecoveryTarget;

  if (worstRecoveryTarget === 'SAFE') {
    const ep = prev.episodeId ?? 'ep_1';
    const shouldSendRecovery = Boolean(prev.episodeActive) && hasDeliveredInEpisode;
    next.episodeActive = false;
    next.escalationSeq = 0;
    next.channelNotifiedInEpisode = false;
    next.actionableWarningNotifiedInEpisode = false;
    next.actionableWarningSeq = 0;
    next.lastImprovementActionableSeq = undefined;
    next.lastImprovementEscalationSeq = undefined;
    next.lastImprovementAt = undefined;
    next.improvementSeq = 0;
    next.missedEstimatedNotifiedInEpisode = false;
    next.missedConfirmedNotifiedInEpisode = false;
    next.reminders = 0;
    next.lastReminderAt = undefined;
    next.lastCooldownByLevel = undefined;
    next.lastNotifiedLevel = undefined;
    next.lastNotifiedAt = undefined;

    if (shouldSendRecovery) {
      return {
        action: 'NOTIFY_RECOVERY',
        shouldNotify: true,
        alertKind: 'RECOVERY',
        notifyLevel: 'SAFE',
        episodeKey: ep,
        notificationKey: `RECOVERY:${ep}:SAFE`,
        reason: 'CONFIRMED_RECOVERY_TO_SAFE',
        isFreshUpdate: true,
        nextState: next,
      };
    }

    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: ep,
      reason: 'CONFIRMED_RECOVERY_TO_SAFE_NO_PRIOR_CHANNEL_ALERT',
      isFreshUpdate: true,
      nextState: next,
    };
  }

  if (worstRecoveryTarget === 'WATCH') {
    const ep = prev.episodeId ?? 'ep_1';
    const legacyEligibleWithoutSeq =
      prev.actionableWarningSeq === undefined &&
      prev.lastImprovementActionableSeq === undefined &&
      (prev.lastNotifiedLevel === 'CRITICAL' ||
        prev.lastNotifiedLevel === 'AT_RISK' ||
        (prev.lastNotifiedLevel === undefined &&
          Boolean(prev.episodeActive) &&
          hasDeliveredInEpisode &&
          (prev.confirmedLevel === 'CRITICAL' || prev.confirmedLevel === 'AT_RISK')));

    const actionableSeq = prev.actionableWarningSeq ?? (legacyEligibleWithoutSeq ? 1 : 0);
    const hasNotifiedActionableCycle =
      actionableSeq > (prev.lastImprovementActionableSeq ?? 0) || legacyEligibleWithoutSeq;
    const hasDeliveredActionable =
      input.hasDeliveredActionableAlertInEpisode !== undefined
        ? input.hasDeliveredActionableAlertInEpisode
        : hasDeliveredInEpisode;

    if (Boolean(prev.episodeActive) && hasNotifiedActionableCycle && hasDeliveredActionable) {
      const nextImpSeq = (prev.improvementSeq ?? 0) + 1;
      next.actionableWarningNotifiedInEpisode = true;
      next.actionableWarningSeq = actionableSeq;
      next.improvementSeq = nextImpSeq;
      next.lastImprovementActionableSeq = actionableSeq;
      next.lastImprovementEscalationSeq = prev.escalationSeq ?? 0;
      next.lastImprovementAt = input.now;
      return {
        action: 'NOTIFY_RECOVERY',
        shouldNotify: true,
        alertKind: 'RECOVERY',
        notifyLevel: 'WATCH',
        episodeKey: ep,
        notificationKey: `RECOVERY:${ep}:WATCH:${nextImpSeq}`,
        reason: 'CONFIRMED_IMPROVEMENT_TO_WATCH',
        isFreshUpdate: true,
        nextState: next,
      };
    }

    return {
      action: 'NONE',
      shouldNotify: false,
      episodeKey: prev.episodeId,
      reason: 'CONFIRMED_IMPROVEMENT_TO_WATCH_NO_ELIGIBLE_WARNING',
      isFreshUpdate: true,
      nextState: next,
    };
  }

  // Intermediate step-down to AT_RISK (CRITICAL -> AT_RISK): still actionable, update silently
  return {
    action: 'NONE',
    shouldNotify: false,
    episodeKey: prev.episodeId,
    reason: 'CONFIRMED_INTERMEDIATE_STEP_DOWN_NO_NOTIFY',
    isFreshUpdate: true,
    nextState: next,
  };
}
