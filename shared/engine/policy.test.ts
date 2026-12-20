import { describe, expect, it } from 'vitest';
import type { AckRecord, AlertState, RiskEvaluation, RiskLevel, TrainSnapshot } from '../types';
import { buildPolicyNotificationText, decide, evaluate, formatTelegramAlertText, POLICY_CONFIG } from './index';

const CREATED_AT = '2026-12-17T10:00:00+05:30';
const SCHED_A = '2026-12-17T16:48:00+05:30';
const SCHED_B = '2026-12-17T17:30:00+05:30';

function emptyAlertState(): AlertState {
  return {
    confirmedLevel: 'UNKNOWN',
    pendingCount: 0,
    lastFreshKey: '',
    reminders: 0,
  };
}

function makeEval(params: {
  level: RiskLevel;
  now: string;
  srcA?: string;
  srcB?: string;
  missedCertainty?: 'CONFIRMED' | 'ESTIMATED';
  stale?: boolean;
  etdB?: string;
  reasons?: RiskEvaluation['reasons'];
}): RiskEvaluation {
  return {
    level: params.level,
    missedCertainty: params.missedCertainty,
    etaA: { at: '2026-12-17T16:50:00+05:30', provenance: 'observed' },
    etdB: { at: params.etdB ?? SCHED_B, provenance: 'predicted' },
    scheduledArrivalA: SCHED_A,
    scheduledDepartureB: SCHED_B,
    sourceUpdatedAtA: params.srcA,
    sourceUpdatedAtB: params.srcB,
    reasons: params.reasons ?? [],
    dataLabel: 'SIMULATED',
    evaluatedAt: params.now,
    stale: params.stale ?? false,
  };
}

function stepPolicy(params: {
  state: AlertState;
  level: RiskLevel;
  now: string;
  src: string;
  ack?: AckRecord | null;
  hasDelivered?: boolean;
  criticalDeliveredAt?: string;
  missedCertainty?: 'CONFIRMED' | 'ESTIMATED';
  stale?: boolean;
  etdB?: string;
  reasons?: RiskEvaluation['reasons'];
}) {
  return decide({
    previousState: params.state,
    evaluation: makeEval({
      level: params.level,
      now: params.now,
      srcA: params.src,
      srcB: params.src,
      missedCertainty: params.missedCertainty,
      stale: params.stale,
      etdB: params.etdB,
      reasons: params.reasons,
    }),
    sourceUpdatedAtA: params.src,
    sourceUpdatedAtB: params.src,
    now: params.now,
    journeyStatus: 'ACTIVE',
    journeyCreatedAt: CREATED_AT,
    scheduledArrivalA: SCHED_A,
    scheduledDepartureB: SCHED_B,
    expectedDepartureB: params.etdB ?? SCHED_B,
    interchangeTargetIso: '2026-12-17T16:50:00+05:30',
    ack: params.ack ?? null,
    hasDeliveredAlertInEpisode: params.hasDelivered,
    criticalDeliveredAt: params.criticalDeliveredAt,
  });
}

describe('shared/engine decide() (Phase 4A pure alert policy)', () => {
  it('establishes initial SAFE baseline silently without incrementing watch confirmation', () => {
    const d1 = stepPolicy({
      state: emptyAlertState(),
      level: 'SAFE',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    });
    expect(d1.shouldNotify).toBe(false);
    expect(d1.reason).toBe('INITIAL_BASELINE_SAFE');
    expect(d1.nextState.confirmedLevel).toBe('SAFE');
    expect(d1.nextState.pendingWatchCount).toBe(0);

    const d2 = stepPolicy({
      state: d1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    });
    expect(d2.shouldNotify).toBe(false);
    expect(d2.nextState.confirmedLevel).toBe('SAFE');
    expect(d2.nextState.pendingWatchCount).toBe(1);
  });

  it('requires two consecutive fresh WATCH evaluations before notifying', () => {
    let state = stepPolicy({
      state: emptyAlertState(),
      level: 'SAFE',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    }).nextState;

    const w1 = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    });
    expect(w1.shouldNotify).toBe(false);
    expect(w1.reason).toBe('AWAITING_SECOND_FRESH_CONFIRMATION');
    expect(w1.nextState.pendingWatchCount).toBe(1);
    expect(w1.nextState.episodeActive).toBeFalsy();
    state = w1.nextState;

    const w2 = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:04:00+05:30',
      src: '2026-12-17T16:04:00+05:30',
    });
    expect(w2.shouldNotify).toBe(true);
    expect(w2.alertKind).toBe('ESCALATION');
    expect(w2.notifyLevel).toBe('WATCH');
    expect(w2.episodeKey).toBe('ep_1');
    expect(w2.notificationKey).toBe('ESCALATION:ep_1:WATCH:1');
    expect(w2.nextState.confirmedLevel).toBe('WATCH');
    expect(w2.nextState.episodeActive).toBe(true);
  });

  it('never counts repeated cached reads (unchanged sourceUpdatedAt) toward confirmation or recovery', () => {
    let state = stepPolicy({
      state: emptyAlertState(),
      level: 'SAFE',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    }).nextState;

    state = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    }).nextState;

    const cached = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:03:00+05:30',
      src: '2026-12-17T16:02:00+05:30', // UNCHANGED!
    });
    expect(cached.isFreshUpdate).toBe(false);
    expect(cached.shouldNotify).toBe(false);
    expect(cached.reason).toBe('CACHED_READ_NO_CONFIRMATION');
    expect(cached.nextState.pendingWatchCount).toBe(1);

    // Also test recovery cached non-counting
    state = stepPolicy({
      state: cached.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:04:00+05:30',
      src: '2026-12-17T16:04:00+05:30',
    }).nextState;

    const rec1 = stepPolicy({
      state,
      level: 'SAFE',
      now: '2026-12-17T16:06:00+05:30',
      src: '2026-12-17T16:06:00+05:30',
      hasDelivered: true,
    });
    expect(rec1.shouldNotify).toBe(false);
    expect(rec1.nextState.pendingRecoveryCount).toBe(1);

    const recCached = stepPolicy({
      state: rec1.nextState,
      level: 'SAFE',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:06:00+05:30', // UNCHANGED!
      hasDelivered: true,
    });
    expect(recCached.shouldNotify).toBe(false);
    expect(recCached.reason).toBe('CACHED_READ_NO_RECOVERY');
    expect(recCached.nextState.pendingRecoveryCount).toBe(1);
  });

  it('rejects out-of-order older sourceUpdatedAt regressions', () => {
    const d1 = stepPolicy({
      state: emptyAlertState(),
      level: 'WATCH',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(d1.isFreshUpdate).toBe(true);

    const regressed = stepPolicy({
      state: d1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:06:00+05:30',
      src: '2026-12-17T16:04:00+05:30', // older!
    });
    expect(regressed.isFreshUpdate).toBe(false);
    expect(regressed.shouldNotify).toBe(false);
    expect(regressed.nextState.pendingWatchCount).toBe(1);
  });

  it('handles mixed sequence SAFE -> WATCH -> AT_RISK without counting WATCH as AT_RISK tick 1', () => {
    let state = stepPolicy({
      state: emptyAlertState(),
      level: 'SAFE',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    }).nextState;

    const s1 = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    });
    expect(s1.shouldNotify).toBe(false);
    state = s1.nextState;

    // 2nd evaluation is AT_RISK: confirms WATCH + opens ep_1, and sets pendingAtRiskCount = 1
    const s2 = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T16:04:00+05:30',
      src: '2026-12-17T16:04:00+05:30',
    });
    expect(s2.shouldNotify).toBe(true);
    expect(s2.notifyLevel).toBe('WATCH');
    expect(s2.reason).toBe('WATCH_CONFIRMED_WITH_AT_RISK_SECOND_TICK');
    expect(s2.nextState.confirmedLevel).toBe('WATCH');
    expect(s2.nextState.pendingAtRiskCount).toBe(1);
    state = s2.nextState;

    // 3rd evaluation (AT_RISK #2) confirms AT_RISK
    const s3 = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T16:06:00+05:30',
      src: '2026-12-17T16:06:00+05:30',
    });
    expect(s3.shouldNotify).toBe(true);
    expect(s3.notifyLevel).toBe('AT_RISK');
    expect(s3.episodeKey).toBe('ep_1');
    expect(s3.notificationKey).toBe('ESCALATION:ep_1:AT_RISK:2');
  });

  it('resets pending WATCH streak on WATCH -> SAFE -> WATCH and skips directly to CRITICAL on WATCH -> CRITICAL', () => {
    let state = stepPolicy({
      state: emptyAlertState(),
      level: 'SAFE',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    }).nextState;

    state = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    }).nextState;
    expect(state.pendingWatchCount).toBe(1);

    const safeInterrupt = stepPolicy({
      state,
      level: 'SAFE',
      now: '2026-12-17T16:04:00+05:30',
      src: '2026-12-17T16:04:00+05:30',
    });
    expect(safeInterrupt.shouldNotify).toBe(false);
    expect(safeInterrupt.nextState.pendingWatchCount).toBe(0);

    const watchAgain = stepPolicy({
      state: safeInterrupt.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:06:00+05:30',
      src: '2026-12-17T16:06:00+05:30',
    });
    expect(watchAgain.shouldNotify).toBe(false);
    expect(watchAgain.nextState.pendingWatchCount).toBe(1);

    // Next evaluation jumps to CRITICAL -> immediate notification (no WATCH delay!)
    const crit = stepPolicy({
      state: watchAgain.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:08:00+05:30',
      src: '2026-12-17T16:08:00+05:30',
    });
    expect(crit.shouldNotify).toBe(true);
    expect(crit.notifyLevel).toBe('CRITICAL');
    expect(crit.nextState.confirmedLevel).toBe('CRITICAL');
    expect(crit.episodeKey).toBe('ep_1');
  });

  it('B7.2: emits one confirmed improvement notification on CRITICAL/AT_RISK -> WATCH -> WATCH while keeping CRITICAL -> AT_RISK silent and preserving active episode', () => {
    let state: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '2026-12-17T10:30:00.000Z|2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 1,
      channelNotifiedInEpisode: true,
      reminders: 0,
    };

    const step1 = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
      hasDelivered: true,
    });
    expect(step1.shouldNotify).toBe(false);
    expect(step1.nextState.confirmedLevel).toBe('CRITICAL');
    expect(step1.nextState.pendingRecoveryCount).toBe(1);

    const step2 = stepPolicy({
      state: step1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
      hasDelivered: true,
    });
    expect(step2.shouldNotify).toBe(true);
    expect(step2.action).toBe('NOTIFY_RECOVERY');
    expect(step2.alertKind).toBe('RECOVERY');
    expect(step2.notifyLevel).toBe('WATCH');
    expect(step2.notificationKey).toBe('RECOVERY:ep_1:WATCH:1');
    expect(step2.reason).toBe('CONFIRMED_IMPROVEMENT_TO_WATCH');
    expect(step2.nextState.confirmedLevel).toBe('WATCH');
    expect(step2.nextState.episodeActive).toBe(true);
  });

  it('sends RECOVERY only when confirmed to SAFE and a prior channel alert was delivered, then enables ep_2', () => {
    // 1) No prior channel delivery -> silent closure
    let silentState: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 0,
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    silentState = stepPolicy({
      state: silentState,
      level: 'SAFE',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
      hasDelivered: false,
    }).nextState;
    const silentRec = stepPolicy({
      state: silentState,
      level: 'SAFE',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
      hasDelivered: false,
    });
    expect(silentRec.shouldNotify).toBe(false);
    expect(silentRec.nextState.episodeActive).toBe(false);

    // 2) With prior channel delivery -> RECOVERY alert emitted, then ep_2 starts on next deterioration
    let activeState: AlertState = {
      confirmedLevel: 'AT_RISK',
      pendingCount: 0,
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 2,
      channelNotifiedInEpisode: true,
      reminders: 0,
    };
    activeState = stepPolicy({
      state: activeState,
      level: 'SAFE',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
      hasDelivered: true,
    }).nextState;
    const rec = stepPolicy({
      state: activeState,
      level: 'SAFE',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
      hasDelivered: true,
    });
    expect(rec.shouldNotify).toBe(true);
    expect(rec.alertKind).toBe('RECOVERY');
    expect(rec.notificationKey).toBe('RECOVERY:ep_1:SAFE');
    expect(rec.nextState.episodeActive).toBe(false);

    // Deterioration after recovery starts ep_2
    const ep2Tick1 = stepPolicy({
      state: rec.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:09:00+05:30',
      src: '2026-12-17T16:09:00+05:30',
    });
    const ep2Tick2 = stepPolicy({
      state: ep2Tick1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:11:00+05:30',
      src: '2026-12-17T16:11:00+05:30',
    });
    expect(ep2Tick2.shouldNotify).toBe(true);
    expect(ep2Tick2.episodeKey).toBe('ep_2');
    expect(ep2Tick2.notificationKey).toBe('ESCALATION:ep_2:WATCH:1');
  });

  it('enforces 15-minute cooldown per level on boundary oscillation while bypassing cooldown on escalation', () => {
    let state = stepPolicy({
      state: emptyAlertState(),
      level: 'SAFE',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    }).nextState;

    state = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    }).nextState;
    const watchConfirm = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:04:00+05:30',
      src: '2026-12-17T16:04:00+05:30',
    });
    expect(watchConfirm.shouldNotify).toBe(true);
    state = watchConfirm.nextState;

    // Immediate escalation to AT_RISK bypasses WATCH cooldown within 15 minutes
    state = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T16:06:00+05:30',
      src: '2026-12-17T16:06:00+05:30',
    }).nextState;
    const atRiskConfirm = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T16:08:00+05:30',
      src: '2026-12-17T16:08:00+05:30',
    });
    expect(atRiskConfirm.shouldNotify).toBe(true);
    state = atRiskConfirm.nextState;

    // Silent step-down to WATCH, then re-escalate to AT_RISK within 15 minutes -> suppressed by AT_RISK cooldown!
    state = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
    }).nextState;
    state = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:12:00+05:30',
    }).nextState;
    expect(state.confirmedLevel).toBe('WATCH');

    state = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T16:14:00+05:30',
      src: '2026-12-17T16:14:00+05:30',
    }).nextState;
    const suppressedOsc = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T16:16:00+05:30', // only 8 min since 16:08 AT_RISK alert (< 15 min)
      src: '2026-12-17T16:16:00+05:30',
    });
    expect(suppressedOsc.shouldNotify).toBe(false);
    expect(suppressedOsc.reason).toBe('AT_RISK_COOLDOWN_ACTIVE');
  });

  it('triggers CRITICAL reminders at +5m and +10m anchored on criticalDeliveredAt and stops at 2', () => {
    let state: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '2026-12-17T10:30:00.000Z|2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 1,
      reminders: 0,
    };
    const deliveredAt = '2026-12-17T16:00:00+05:30';

    // Before 5m -> no reminder
    const before = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:04:59+05:30',
      src: '2026-12-17T16:00:00+05:30',
      criticalDeliveredAt: deliveredAt,
    });
    expect(before.shouldNotify).toBe(false);

    // At +5m (even with cached unchanged sourceUpdatedAt) -> Reminder #1
    const rem1 = stepPolicy({
      state: before.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
      criticalDeliveredAt: deliveredAt,
    });
    expect(rem1.shouldNotify).toBe(true);
    expect(rem1.alertKind).toBe('REMINDER');
    expect(rem1.reminderNumber).toBe(1);
    expect(rem1.notificationKey).toBe('REMINDER:ep_1:CRITICAL:1');

    // At +10m -> Reminder #2
    const rem2 = stepPolicy({
      state: rem1.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
      criticalDeliveredAt: deliveredAt,
    });
    expect(rem2.shouldNotify).toBe(true);
    expect(rem2.reminderNumber).toBe(2);
    expect(rem2.notificationKey).toBe('REMINDER:ep_1:CRITICAL:2');

    // At +20m -> no 3rd reminder
    const rem3 = stepPolicy({
      state: rem2.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:20:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
      criticalDeliveredAt: deliveredAt,
    });
    expect(rem3.shouldNotify).toBe(false);
    expect(rem3.reason).toBe('CRITICAL_REMINDERS_EXHAUSTED');
  });

  it('suppresses equal/lower severity and reminders on ACK while allowing higher escalation & MISSED_CONFIRMED', () => {
    let state: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 0,
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 1,
      reminders: 0,
    };

    const ackWatch: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'WATCH',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:03:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:03:00+05:30',
    };

    // Escalation to CRITICAL > acked WATCH -> MUST notify!
    const crit = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
      ack: ackWatch,
    });
    expect(crit.shouldNotify).toBe(true);
    expect(crit.notifyLevel).toBe('CRITICAL');

    // Now ACK CRITICAL -> reminder suppressed, yet MISSED_CONFIRMED STILL bypasses ACK and closes journey
    const ackCrit: AckRecord = {
      ...ackWatch,
      ackedLevel: 'CRITICAL',
      ackVersion: 2,
    };
    const remSuppressed = stepPolicy({
      state: crit.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:12:00+05:30',
      ack: ackCrit,
      criticalDeliveredAt: '2026-12-17T16:05:00+05:30',
    });
    expect(remSuppressed.shouldNotify).toBe(false);
    expect(remSuppressed.reason).toBe('CRITICAL_REMINDER_SUPPRESSED_BY_ACK');

    const missedConf = stepPolicy({
      state: remSuppressed.nextState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T17:40:00+05:30',
      src: '2026-12-17T17:40:00+05:30',
      ack: ackCrit,
    });
    expect(missedConf.shouldNotify).toBe(true);
    expect(missedConf.alertKind).toBe('MISSED_CONFIRMED');
    expect(missedConf.closeStatus).toBe('RESOLVED_MISSED_CONFIRMED');
  });

  it('keeps journey ACTIVE on MISSED_ESTIMATED, later notifies MISSED_CONFIRMED, or emits ESTIMATED_MISSED_CLEARED if disproved', () => {
    const est = stepPolicy({
      state: emptyAlertState(),
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      now: '2026-12-17T17:32:00+05:30',
      src: '2026-12-17T17:32:00+05:30',
    });
    expect(est.shouldNotify).toBe(true);
    expect(est.alertKind).toBe('MISSED_ESTIMATED');
    expect(est.closeStatus).toBeUndefined();
    expect(est.notificationKey).toBe('MISSED_ESTIMATED:ep_1:MISSED');

    // Repeated MISSED_ESTIMATED does not spam
    const estDup = stepPolicy({
      state: est.nextState,
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      now: '2026-12-17T17:34:00+05:30',
      src: '2026-12-17T17:34:00+05:30',
    });
    expect(estDup.shouldNotify).toBe(false);

    // Scenario A: Confirmed missed later -> distinct notification + resolves journey
    const conf = stepPolicy({
      state: est.nextState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T17:42:00+05:30',
      src: '2026-12-17T17:42:00+05:30',
    });
    expect(conf.shouldNotify).toBe(true);
    expect(conf.alertKind).toBe('MISSED_CONFIRMED');
    expect(conf.notificationKey).toBe('MISSED_CONFIRMED:ep_1:MISSED');
    expect(conf.closeStatus).toBe('RESOLVED_MISSED_CONFIRMED');

    // Scenario B: Disproved by fresh non-missed data -> ESTIMATED_MISSED_CLEARED
    const cleared = stepPolicy({
      state: est.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T17:36:00+05:30',
      src: '2026-12-17T17:36:00+05:30',
    });
    expect(cleared.shouldNotify).toBe(true);
    expect(cleared.alertKind).toBe('ESTIMATED_MISSED_CLEARED');
  });

  it('preserves confirmedLevel across UNKNOWN, gates UNKNOWN_NOTICE, and expires to COMPLETED_OUTCOME_UNKNOWN after +180m', () => {
    const watchState: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 2,
      pendingAtRiskCount: 1,
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };

    const unk1 = stepPolicy({
      state: watchState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T10:30:00+05:30',
    });
    expect(unk1.shouldNotify).toBe(true);
    expect(unk1.alertKind).toBe('UNKNOWN_NOTICE');
    expect(unk1.nextState.confirmedLevel).toBe('WATCH');
    expect(unk1.nextState.pendingAtRiskCount).toBe(0);

    // Second UNKNOWN in same outage does not spam UNKNOWN_NOTICE
    const unk2 = stepPolicy({
      state: unk1.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T10:30:00+05:30',
    });
    expect(unk2.shouldNotify).toBe(false);

    // Monitoring window deadline: delayed expectedDepartureB = 18:00 + 180 min = 21:00
    const beforeDeadline = stepPolicy({
      state: watchState,
      level: 'UNKNOWN',
      now: '2026-12-17T20:59:00+05:30',
      src: '2026-12-17T18:00:00+05:30',
      etdB: '2026-12-17T18:00:00+05:30',
    });
    expect(beforeDeadline.closeStatus).toBeUndefined();

    const atDeadline = stepPolicy({
      state: watchState,
      level: 'UNKNOWN',
      now: '2026-12-17T21:00:00+05:30',
      src: '2026-12-17T18:00:00+05:30',
      etdB: '2026-12-17T18:00:00+05:30',
    });
    expect(atDeadline.closeStatus).toBe('COMPLETED_OUTCOME_UNKNOWN');
    expect(atDeadline.nextState.episodeActive).toBe(false);
    expect(atDeadline.shouldNotify).toBe(false);
    expect(POLICY_CONFIG.maxMonitoringWindowAfterDepartureMinutes).toBe(180);
  });

  it('uses 48h fallback deadline when schedule absent, ignores non-ACTIVE journeys, and gates UNKNOWN far in advance at SAFE', () => {
    // 1. Far in advance (>90m) at SAFE -> no UNKNOWN_NOTICE spam
    const farUnk = decide({
      previousState: { ...emptyAlertState(), confirmedLevel: 'SAFE' },
      evaluation: makeEval({
        level: 'UNKNOWN',
        stale: true,
        now: '2026-12-17T12:00:00+05:30',
        srcA: '2026-12-17T10:00:00+05:30',
        srcB: '2026-12-17T10:00:00+05:30',
      }),
      now: '2026-12-17T12:00:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
      interchangeTargetIso: '2026-12-17T16:50:00+05:30',
    });
    expect(farUnk.shouldNotify).toBe(false);
    expect(farUnk.reason).toBe('UNKNOWN_LOW_RISK_FAR_INTERCHANGE');

    // 2. Fallback 48h deadline when neither scheduledDepartureB nor expectedDepartureB exists
    const noSchedAt48h = decide({
      previousState: emptyAlertState(),
      evaluation: {
        level: 'UNKNOWN',
        reasons: ['MISSING_ARRIVAL_A'],
        dataLabel: 'LIVE',
        evaluatedAt: '2026-12-19T10:00:00+05:30',
        stale: false,
      },
      now: '2026-12-19T10:00:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
    });
    expect(noSchedAt48h.closeStatus).toBe('COMPLETED_OUTCOME_UNKNOWN');

    // 3. Non-ACTIVE journey returns no-op without notifications
    const stopped = decide({
      previousState: emptyAlertState(),
      evaluation: makeEval({
        level: 'CRITICAL',
        now: '2026-12-17T16:50:00+05:30',
        srcA: '2026-12-17T16:50:00+05:30',
        srcB: '2026-12-17T16:50:00+05:30',
      }),
      now: '2026-12-17T16:50:00+05:30',
      journeyStatus: 'STOPPED_BY_USER',
      journeyCreatedAt: CREATED_AT,
    });
    expect(stopped.shouldNotify).toBe(false);
    expect(stopped.reason).toBe('JOURNEY_NOT_ACTIVE');
  });

  it('escalates immediately from initial UNKNOWN directly to CRITICAL', () => {
    const d = stepPolicy({
      state: emptyAlertState(),
      level: 'CRITICAL',
      now: '2026-12-17T16:40:00+05:30',
      src: '2026-12-17T16:40:00+05:30',
    });
    expect(d.shouldNotify).toBe(true);
    expect(d.alertKind).toBe('ESCALATION');
    expect(d.notifyLevel).toBe('CRITICAL');
    expect(d.episodeKey).toBe('ep_1');
    expect(d.nextState.confirmedLevel).toBe('CRITICAL');
  });

  it('resets incomplete pending watch/at-risk streak when fresh SAFE arrives', () => {
    const w1 = stepPolicy({
      state: emptyAlertState(),
      level: 'AT_RISK',
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
    });
    expect(w1.nextState.pendingAtRiskCount).toBe(1);
    const backSafe = stepPolicy({
      state: w1.nextState,
      level: 'SAFE',
      now: '2026-12-17T16:02:00+05:30',
      src: '2026-12-17T16:02:00+05:30',
    });
    expect(backSafe.shouldNotify).toBe(false);
    expect(backSafe.nextState.pendingWatchCount).toBe(0);
    expect(backSafe.nextState.pendingAtRiskCount).toBe(0);
  });

  it('confirms AT_RISK directly after two consecutive fresh AT_RISK ticks', () => {
    const a1 = stepPolicy({
      state: { ...emptyAlertState(), confirmedLevel: 'SAFE' },
      level: 'AT_RISK',
      now: '2026-12-17T16:01:00+05:30',
      src: '2026-12-17T16:01:00+05:30',
    });
    expect(a1.shouldNotify).toBe(false);
    const a2 = stepPolicy({
      state: a1.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T16:03:00+05:30',
      src: '2026-12-17T16:03:00+05:30',
    });
    expect(a2.shouldNotify).toBe(true);
    expect(a2.notifyLevel).toBe('AT_RISK');
    expect(a2.reason).toBe('AT_RISK_TWO_FRESH_CONFIRMATIONS');
  });

  it('triggers CRITICAL time-based escalation even on unchanged cached sourceUpdatedAt', () => {
    const baseState: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 0,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T16:00:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T16:00:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    const d = stepPolicy({
      state: baseState,
      level: 'CRITICAL',
      now: '2026-12-17T16:25:00+05:30',
      src: '2026-12-17T16:00:00.000Z',
    });
    expect(d.shouldNotify).toBe(true);
    expect(d.notifyLevel).toBe('CRITICAL');
    expect(d.reason).toBe('CRITICAL_TIME_BASED_ESCALATION');
  });

  it('enforces 15-minute cooldown for WATCH re-notification in the same episode', () => {
    const watchState: AlertState = {
      confirmedLevel: 'SAFE',
      pendingCount: 0,
      pendingWatchCount: 1,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      lastNotifiedLevel: 'WATCH',
      lastCooldownByLevel: { WATCH: '2026-12-17T16:00:00+05:30' },
      reminders: 0,
    };
    const cooled = stepPolicy({
      state: watchState,
      level: 'WATCH',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
    });
    expect(cooled.shouldNotify).toBe(false);
    expect(cooled.reason).toBe('WATCH_COOLDOWN_ACTIVE');
  });

  it('allows AT_RISK notification once 15-minute AT_RISK cooldown expires', () => {
    const atRiskState: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 1,
      pendingAtRiskCount: 1,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      lastNotifiedLevel: 'AT_RISK',
      lastCooldownByLevel: { AT_RISK: '2026-12-17T16:00:00+05:30' },
      reminders: 0,
    };
    const afterCooldown = stepPolicy({
      state: atRiskState,
      level: 'AT_RISK',
      now: '2026-12-17T16:16:00+05:30',
      src: '2026-12-17T16:16:00+05:30',
    });
    expect(afterCooldown.shouldNotify).toBe(true);
    expect(afterCooldown.notifyLevel).toBe('AT_RISK');
  });

  it('suppresses WATCH escalation when episode WATCH or higher is already ACKed', () => {
    const state: AlertState = {
      confirmedLevel: 'SAFE',
      pendingCount: 1,
      pendingWatchCount: 1,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    const ack: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'WATCH',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:05:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:05:00+05:30',
    };
    const d = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
      ack,
    });
    expect(d.shouldNotify).toBe(false);
    expect(d.reason).toBe('WATCH_CONFIRMED_SUPPRESSED_BY_ACK');
  });

  it('does NOT allow AT_RISK ACK to suppress higher CRITICAL escalation', () => {
    const state: AlertState = {
      confirmedLevel: 'AT_RISK',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    const ack: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'AT_RISK',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:05:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:05:00+05:30',
    };
    const d = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:12:00+05:30',
      ack,
    });
    expect(d.shouldNotify).toBe(true);
    expect(d.notifyLevel).toBe('CRITICAL');
  });

  it('ignores stale ep_1 ACK once ep_2 opens after SAFE recovery', () => {
    const recovered: AlertState = {
      confirmedLevel: 'SAFE',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: false,
      reminders: 0,
    };
    const oldAck: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'CRITICAL',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:05:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:05:00+05:30',
    };
    const d = stepPolicy({
      state: recovered,
      level: 'CRITICAL',
      now: '2026-12-17T16:20:00+05:30',
      src: '2026-12-17T16:20:00+05:30',
      ack: oldAck,
    });
    expect(d.shouldNotify).toBe(true);
    expect(d.episodeKey).toBe('ep_2');
    expect(d.notifyLevel).toBe('CRITICAL');
  });

  it('delivers CRITICAL reminder #1, reminder #2, and caps at maxCriticalRemindersPerEpisode=2', () => {
    const critDeliveredAt = '2026-12-17T16:30:00+05:30';
    let state: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };

    const r1 = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:36:00+05:30',
      src: '2026-12-17T16:36:00+05:30',
      criticalDeliveredAt: critDeliveredAt,
    });
    expect(r1.shouldNotify).toBe(true);
    expect(r1.reminderNumber).toBe(1);
    expect(r1.notificationKey).toBe('REMINDER:ep_1:CRITICAL:1');
    state = r1.nextState;

    const r2 = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:42:00+05:30',
      src: '2026-12-17T16:42:00+05:30',
      criticalDeliveredAt: critDeliveredAt,
    });
    expect(r2.shouldNotify).toBe(true);
    expect(r2.reminderNumber).toBe(2);
    expect(r2.notificationKey).toBe('REMINDER:ep_1:CRITICAL:2');
    state = r2.nextState;

    const r3 = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:50:00+05:30',
      src: '2026-12-17T16:50:00+05:30',
      criticalDeliveredAt: critDeliveredAt,
    });
    expect(r3.shouldNotify).toBe(false);
    expect(r3.reason).toBe('CRITICAL_REMINDERS_EXHAUSTED');
  });

  it('holds CRITICAL reminders until original delivery timestamp is recorded', () => {
    const state: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    const waiting = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T16:40:00+05:30',
      src: '2026-12-17T16:40:00+05:30',
      criticalDeliveredAt: undefined,
    });
    expect(waiting.shouldNotify).toBe(false);
    expect(waiting.reason).toBe('REMINDER_WAITING_FOR_ORIGINAL_DELIVERY');
  });

  it('still emits one-time UNKNOWN_NOTICE after CRITICAL is acknowledged (Finding C)', () => {
    const state: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    const ack: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'CRITICAL',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:25:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:25:00+05:30',
    };
    const d = stepPolicy({
      state,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:30:00+05:30',
      src: '2026-12-17T16:00:00+05:30',
      ack,
    });
    expect(d.shouldNotify).toBe(true);
    expect(d.alertKind).toBe('UNKNOWN_NOTICE');
    expect(d.notificationKey).toBe('UNKNOWN:ep_1:1');
    expect(d.nextState.confirmedLevel).toBe('CRITICAL');
  });

  it('increments unknownNoticeSeq across distinct outages separated by fresh data', () => {
    const state: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };
    const u1 = stepPolicy({
      state,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T15:00:00+05:30',
    });
    expect(u1.notificationKey).toBe('UNKNOWN:ep_1:1');

    const back = stepPolicy({
      state: u1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
    });
    expect(back.nextState.unknownNoticeActive).toBe(false);

    const u2InsideCooldown = stepPolicy({
      state: back.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
    });
    expect(u2InsideCooldown.shouldNotify).toBe(false);
    expect(u2InsideCooldown.reason).toBe('UNKNOWN_COOLDOWN_ACTIVE');

    const u2 = stepPolicy({
      state: u2InsideCooldown.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:35:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
    });
    expect(u2.shouldNotify).toBe(true);
    expect(u2.notificationKey).toBe('UNKNOWN:ep_1:2');
  });

  it('emits UNKNOWN_NOTICE when SAFE is within the 90-minute interchange window', () => {
    const d = stepPolicy({
      state: { ...emptyAlertState(), confirmedLevel: 'SAFE' },
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T15:00:00+05:30',
    });
    expect(d.shouldNotify).toBe(true);
    expect(d.alertKind).toBe('UNKNOWN_NOTICE');
  });

  it('steps down silently from CRITICAL to AT_RISK after 2 fresh evaluations', () => {
    const critState: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 1,
    };
    const r1 = stepPolicy({
      state: critState,
      level: 'AT_RISK',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
      hasDelivered: true,
    });
    expect(r1.shouldNotify).toBe(false);
    expect(r1.nextState.confirmedLevel).toBe('CRITICAL');

    const r2 = stepPolicy({
      state: r1.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:12:00+05:30',
      hasDelivered: true,
    });
    expect(r2.shouldNotify).toBe(false);
    expect(r2.reason).toBe('CONFIRMED_INTERMEDIATE_STEP_DOWN_NO_NOTIFY');
    expect(r2.nextState.confirmedLevel).toBe('AT_RISK');
    expect(r2.nextState.episodeActive).toBe(true);
  });

  it('suppresses SAFE recovery message if no prior alert was delivered in the episode', () => {
    const watchState: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 0,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      channelNotifiedInEpisode: false,
      reminders: 0,
    };
    const s1 = stepPolicy({
      state: watchState,
      level: 'SAFE',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
      hasDelivered: false,
    });
    const s2 = stepPolicy({
      state: s1.nextState,
      level: 'SAFE',
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:12:00+05:30',
      hasDelivered: false,
    });
    expect(s2.shouldNotify).toBe(false);
    expect(s2.reason).toBe('CONFIRMED_RECOVERY_TO_SAFE_NO_PRIOR_CHANNEL_ALERT');
    expect(s2.nextState.episodeActive).toBe(false);
  });

  it('emits ESTIMATED_MISSED_CLEARED to AT_RISK while keeping episode active', () => {
    const estState: AlertState = {
      confirmedLevel: 'MISSED',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      missedEstimatedNotifiedInEpisode: true,
      reminders: 0,
    };
    const cleared = stepPolicy({
      state: estState,
      level: 'AT_RISK',
      now: '2026-12-17T16:45:00+05:30',
      src: '2026-12-17T16:45:00+05:30',
    });
    expect(cleared.shouldNotify).toBe(true);
    expect(cleared.alertKind).toBe('ESTIMATED_MISSED_CLEARED');
    expect(cleared.notifyLevel).toBe('AT_RISK');
    expect(cleared.nextState.episodeActive).toBe(true);
    expect(cleared.nextState.confirmedLevel).toBe('AT_RISK');
    expect(cleared.nextState.missedEstimatedNotifiedInEpisode).toBe(false);
  });

  it('allows MISSED_CONFIRMED to bypass MISSED ACK and stops repeat notification on duplicate evaluation', () => {
    const estState: AlertState = {
      confirmedLevel: 'MISSED',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      missedEstimatedNotifiedInEpisode: true,
      reminders: 0,
    };
    const ack: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'MISSED',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:40:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:40:00+05:30',
    };
    const conf = stepPolicy({
      state: estState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T16:55:00+05:30',
      src: '2026-12-17T16:55:00+05:30',
      ack,
    });
    expect(conf.shouldNotify).toBe(true);
    expect(conf.alertKind).toBe('MISSED_CONFIRMED');
    expect(conf.closeStatus).toBe('RESOLVED_MISSED_CONFIRMED');

    const dup = stepPolicy({
      state: conf.nextState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T16:56:00+05:30',
      src: '2026-12-17T16:56:00+05:30',
      ack,
    });
    expect(dup.shouldNotify).toBe(false);
    expect(dup.reason).toBe('MISSED_CONFIRMED_ALREADY_NOTIFIED');
  });

  // =========================================================================
  // B6.1 PART 1 — CRITICAL REMINDER EPISODE CORRECTNESS REGRESSION TESTS
  // =========================================================================

  it('B6.1 Part 1: preserves CRITICAL reminder count across CRITICAL -> two fresh AT_RISK -> CRITICAL and never regenerates reminder keys', () => {
    const t0 = '2026-12-17T15:00:00+05:30';
    const d0 = stepPolicy({ state: emptyAlertState(), level: 'CRITICAL', now: t0, src: t0 });
    expect(d0.shouldNotify).toBe(true);
    expect(d0.notificationKey).toBe('ESCALATION:ep_1:CRITICAL:1');

    // Deliver both episode reminders (+5m and +10m)
    const r1 = stepPolicy({
      state: d0.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:05:00+05:30',
      src: t0,
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(r1.notificationKey).toBe('REMINDER:ep_1:CRITICAL:1');

    const r2 = stepPolicy({
      state: r1.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:10:00+05:30',
      src: t0,
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(r2.notificationKey).toBe('REMINDER:ep_1:CRITICAL:2');
    expect(r2.nextState.reminders).toBe(2);

    // Intermediate recovery: CRITICAL -> two fresh AT_RISK ticks
    const down1 = stepPolicy({
      state: r2.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T15:12:00+05:30',
      src: '2026-12-17T15:12:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(down1.shouldNotify).toBe(false);

    const down2 = stepPolicy({
      state: down1.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T15:14:00+05:30',
      src: '2026-12-17T15:14:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(down2.shouldNotify).toBe(false);
    expect(down2.reason).toBe('CONFIRMED_INTERMEDIATE_STEP_DOWN_NO_NOTIFY');
    expect(down2.nextState.confirmedLevel).toBe('AT_RISK');
    expect(down2.nextState.episodeActive).toBe(true);
    expect(down2.nextState.reminders).toBe(2);

    // Genuine re-deterioration back to CRITICAL must still notify immediately (no blanket CRITICAL cooldown)
    const reEsc = stepPolicy({
      state: down2.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:16:00+05:30',
      src: '2026-12-17T15:16:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(reEsc.shouldNotify).toBe(true);
    expect(reEsc.alertKind).toBe('ESCALATION');
    expect(reEsc.notificationKey).toBe('ESCALATION:ep_1:CRITICAL:2');
    expect(reEsc.nextState.reminders).toBe(2);

    // Subsequent CRITICAL ticks in ep_1 must NOT regenerate REMINDER:ep_1:CRITICAL:1 or :2
    const afterReEsc = stepPolicy({
      state: reEsc.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:21:00+05:30',
      src: '2026-12-17T15:16:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(afterReEsc.shouldNotify).toBe(false);
    expect(afterReEsc.reason).toBe('CRITICAL_REMINDERS_EXHAUSTED');
  });

  it('B6.1 Part 1: preserves partial reminder count across CRITICAL -> two fresh WATCH -> CRITICAL and multiple cycles without duplicate keys', () => {
    const t0 = '2026-12-17T15:00:00+05:30';
    let state = stepPolicy({ state: emptyAlertState(), level: 'CRITICAL', now: t0, src: t0 }).nextState;

    // Emit only Reminder #1 at +5m
    const rem1 = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T15:05:00+05:30',
      src: t0,
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(rem1.notificationKey).toBe('REMINDER:ep_1:CRITICAL:1');
    state = rem1.nextState;

    // Cycle 1: CRITICAL -> two fresh WATCH -> CRITICAL
    state = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T15:06:00+05:30',
      src: '2026-12-17T15:06:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    }).nextState;
    const watchDown = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T15:08:00+05:30',
      src: '2026-12-17T15:08:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(watchDown.nextState.confirmedLevel).toBe('WATCH');
    expect(watchDown.nextState.reminders).toBe(1);

    const critAgain1 = stepPolicy({
      state: watchDown.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:10:00+05:30',
      src: '2026-12-17T15:10:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(critAgain1.shouldNotify).toBe(true);
    expect(critAgain1.notificationKey).toBe('ESCALATION:ep_1:CRITICAL:2');
    expect(critAgain1.nextState.reminders).toBe(1);

    // Next CRITICAL tick emits ONLY Reminder #2 (never re-emitting :1)
    const rem2 = stepPolicy({
      state: critAgain1.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:11:00+05:30',
      src: '2026-12-17T15:10:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(rem2.shouldNotify).toBe(true);
    expect(rem2.reminderNumber).toBe(2);
    expect(rem2.notificationKey).toBe('REMINDER:ep_1:CRITICAL:2');

    // Cycle 2: CRITICAL -> two fresh AT_RISK -> CRITICAL stays exhausted (still <= 2 reminders per episode)
    let c2 = stepPolicy({
      state: rem2.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T15:13:00+05:30',
      src: '2026-12-17T15:13:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    }).nextState;
    c2 = stepPolicy({
      state: c2,
      level: 'AT_RISK',
      now: '2026-12-17T15:15:00+05:30',
      src: '2026-12-17T15:15:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    }).nextState;
    const critAgain2 = stepPolicy({
      state: c2,
      level: 'CRITICAL',
      now: '2026-12-17T15:17:00+05:30',
      src: '2026-12-17T15:17:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(critAgain2.notificationKey).toBe('ESCALATION:ep_1:CRITICAL:3');

    const exhausted = stepPolicy({
      state: critAgain2.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:25:00+05:30',
      src: '2026-12-17T15:17:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(exhausted.shouldNotify).toBe(false);
    expect(exhausted.reason).toBe('CRITICAL_REMINDERS_EXHAUSTED');

    // Genuine SAFE recovery closes ep_1, and subsequent CRITICAL starts ep_2 with fresh reminder budget
    let recState = stepPolicy({
      state: exhausted.nextState,
      level: 'SAFE',
      now: '2026-12-17T15:27:00+05:30',
      src: '2026-12-17T15:27:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    }).nextState;
    const recDone = stepPolicy({
      state: recState,
      level: 'SAFE',
      now: '2026-12-17T15:29:00+05:30',
      src: '2026-12-17T15:29:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: t0,
    });
    expect(recDone.alertKind).toBe('RECOVERY');
    expect(recDone.nextState.episodeActive).toBe(false);
    expect(recDone.nextState.reminders).toBe(0);

    const ep2Start = '2026-12-17T15:35:00+05:30';
    const ep2Crit = stepPolicy({
      state: recDone.nextState,
      level: 'CRITICAL',
      now: ep2Start,
      src: ep2Start,
    });
    expect(ep2Crit.episodeKey).toBe('ep_2');
    expect(ep2Crit.notificationKey).toBe('ESCALATION:ep_2:CRITICAL:1');

    const ep2Rem1 = stepPolicy({
      state: ep2Crit.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:40:00+05:30',
      src: ep2Start,
      hasDelivered: true,
      criticalDeliveredAt: ep2Start,
    });
    expect(ep2Rem1.shouldNotify).toBe(true);
    expect(ep2Rem1.notificationKey).toBe('REMINDER:ep_2:CRITICAL:1');
  });

  it('B6.1 Part 1: ACK prevents re-escalation CRITICAL & reminders in ep_1 while MISSED_CONFIRMED still fires immediately', () => {
    const t0 = '2026-12-17T15:00:00+05:30';
    let state = stepPolicy({ state: emptyAlertState(), level: 'CRITICAL', now: t0, src: t0 }).nextState;
    const ack: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'CRITICAL',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T15:02:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T15:02:00+05:30',
    };
    state = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T15:04:00+05:30',
      src: '2026-12-17T15:04:00+05:30',
      ack,
    }).nextState;
    state = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T15:06:00+05:30',
      src: '2026-12-17T15:06:00+05:30',
      ack,
    }).nextState;

    const reCritSuppressed = stepPolicy({
      state,
      level: 'CRITICAL',
      now: '2026-12-17T15:08:00+05:30',
      src: '2026-12-17T15:08:00+05:30',
      ack,
    });
    expect(reCritSuppressed.shouldNotify).toBe(false);
    expect(reCritSuppressed.reason).toBe('CRITICAL_SUPPRESSED_BY_ACK');

    const missedConfirmed = stepPolicy({
      state: reCritSuppressed.nextState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T17:40:00+05:30',
      src: '2026-12-17T17:40:00+05:30',
      ack,
    });
    expect(missedConfirmed.shouldNotify).toBe(true);
    expect(missedConfirmed.alertKind).toBe('MISSED_CONFIRMED');
  });

  // =========================================================================
  // B6.1 PART 2 — UNKNOWN NOTIFICATION FLOOD PROTECTION REGRESSION TESTS
  // =========================================================================

  it('B6.1 Part 2: enforces 30-minute UNKNOWN cooldown across fresh/stale transitions without erasing cooldown on temporary recovery or SAFE closure', () => {
    expect((POLICY_CONFIG as Record<string, unknown>).unknownCooldownMinutes).toBe(30);

    const watchState: AlertState = {
      confirmedLevel: 'WATCH',
      pendingCount: 0,
      lastFreshKey: '',
      lastSourceUpdatedAtA: '2026-12-17T10:30:00.000Z',
      lastSourceUpdatedAtB: '2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      reminders: 0,
    };

    // 1. First eligible UNKNOWN emits immediately at 16:00
    const u1 = stepPolicy({
      state: watchState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:00:00+05:30',
      src: '2026-12-17T15:00:00+05:30',
    });
    expect(u1.shouldNotify).toBe(true);
    expect(u1.alertKind).toBe('UNKNOWN_NOTICE');
    expect(u1.notificationKey).toBe('UNKNOWN:ep_1:1');

    // 2. Uninterrupted UNKNOWN past 30m (16:45) does NOT repeat merely because cooldown expired
    const uninterrupted = stepPolicy({
      state: u1.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:45:00+05:30',
      src: '2026-12-17T15:00:00+05:30',
    });
    expect(uninterrupted.shouldNotify).toBe(false);
    expect(uninterrupted.reason).toBe('UNKNOWN_NOTICE_ALREADY_SENT');

    // 3. Temporary fresh recovery at 16:05 clears unknownNoticeActive but preserves UNKNOWN cooldown timestamp
    const freshBack = stepPolicy({
      state: u1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(freshBack.nextState.unknownNoticeActive).toBe(false);

    // 4. New outage inside 30-min cooldown (16:22) and at exact boundary - 1s (16:29:59) is suppressed
    const insideCooldown = stepPolicy({
      state: freshBack.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:22:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(insideCooldown.shouldNotify).toBe(false);
    expect(insideCooldown.reason).toBe('UNKNOWN_COOLDOWN_ACTIVE');
    // Confirmed risk stays preserved while UI shows evaluation UNKNOWN
    expect(insideCooldown.nextState.confirmedLevel).toBe('WATCH');

    const oneSecBefore = stepPolicy({
      state: insideCooldown.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:29:59+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(oneSecBefore.shouldNotify).toBe(false);
    expect(oneSecBefore.reason).toBe('UNKNOWN_COOLDOWN_ACTIVE');

    // 5. Outage persists to exact 30m cooldown boundary (16:30:00) -> becomes eligible once!
    const atBoundary = stepPolicy({
      state: oneSecBefore.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:30:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(atBoundary.shouldNotify).toBe(true);
    expect(atBoundary.alertKind).toBe('UNKNOWN_NOTICE');
    expect(atBoundary.notificationKey).toBe('UNKNOWN:ep_1:2');

    // Rest of that continued outage stays quiet
    const afterBoundary = stepPolicy({
      state: atBoundary.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:35:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(afterBoundary.shouldNotify).toBe(false);
    expect(afterBoundary.reason).toBe('UNKNOWN_NOTICE_ALREADY_SENT');

    // 6. SAFE recovery closes ep_1, yet MUST NOT erase UNKNOWN cooldown for subsequent outage inside 30m
    let sSafe = stepPolicy({
      state: atBoundary.nextState,
      level: 'SAFE',
      now: '2026-12-17T16:32:00+05:30',
      src: '2026-12-17T16:32:00+05:30',
      hasDelivered: true,
    }).nextState;
    sSafe = stepPolicy({
      state: sSafe,
      level: 'SAFE',
      now: '2026-12-17T16:34:00+05:30',
      src: '2026-12-17T16:34:00+05:30',
      hasDelivered: true,
    }).nextState;
    expect(sSafe.episodeActive).toBe(false);

    const safeOutageSuppressed = stepPolicy({
      state: sSafe,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:50:00+05:30', // only 20m after 16:30 UNKNOWN_NOTICE
      src: '2026-12-17T16:34:00+05:30',
    });
    expect(safeOutageSuppressed.shouldNotify).toBe(false);
    expect(safeOutageSuppressed.reason).toBe('UNKNOWN_COOLDOWN_ACTIVE');

    // 7. UNKNOWN followed immediately by fresh CRITICAL notifies CRITICAL immediately
    const immCrit = stepPolicy({
      state: safeOutageSuppressed.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:52:00+05:30',
      src: '2026-12-17T16:52:00+05:30',
    });
    expect(immCrit.shouldNotify).toBe(true);
    expect(immCrit.notifyLevel).toBe('CRITICAL');
  });

  it('B6.1 Part 2: supports legacy stored AlertState without lastUnknownNotifiedAt, independent journeys, and duplicate eval protection', () => {
    // Legacy state with unknownNoticeActive=true and no lastUnknownNotifiedAt still suppresses ongoing outage
    const legacyActive: AlertState = {
      confirmedLevel: 'AT_RISK',
      pendingCount: 0,
      lastFreshKey: '',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      unknownNoticeActive: true,
      unknownNoticeSeq: 1,
      reminders: 0,
    };
    const legacyMid = stepPolicy({
      state: legacyActive,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T15:50:00+05:30',
    });
    expect(legacyMid.shouldNotify).toBe(false);
    expect(legacyMid.reason).toBe('UNKNOWN_NOTICE_ALREADY_SENT');

    // Legacy state not in outage emits first eligible UNKNOWN immediately
    const legacyFresh: AlertState = { ...legacyActive, unknownNoticeActive: false, unknownNoticeSeq: 0 };
    const journeyA1 = stepPolicy({
      state: legacyFresh,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T15:50:00+05:30',
    });
    expect(journeyA1.shouldNotify).toBe(true);

    // Duplicate evaluation at identical timestamp does not re-emit
    const dupEval = stepPolicy({
      state: journeyA1.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T15:50:00+05:30',
    });
    expect(dupEval.shouldNotify).toBe(false);

    // Independent Journey B has its own AlertState and emits immediately despite Journey A cooldown
    const journeyB1 = stepPolicy({
      state: { ...legacyFresh },
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T15:50:00+05:30',
    });
    expect(journeyB1.shouldNotify).toBe(true);
    expect(journeyB1.notificationKey).toBe('UNKNOWN:ep_1:1');
  });

  it('B7.1 end-to-end: post-arrival 120m gap emits zero false alerts before departure, emits one truthful UNKNOWN_NOTICE at departure, and suppresses repeats', () => {
    const mkSnap = (
      trainNumber: string,
      opts: {
        arrivalAt?: string;
        arrivalProvenance?: 'observed' | 'predicted';
        departureAt?: string;
        departureProvenance?: 'observed' | 'predicted';
        sourceUpdatedAt: string;
      }
    ): TrainSnapshot => ({
      trainNumber,
      startDate: '2026-12-17',
      calls: [
        {
          stationCode: 'PNBE',
          arrival: opts.arrivalAt
            ? { at: opts.arrivalAt, provenance: opts.arrivalProvenance ?? 'observed' }
            : undefined,
          departure: opts.departureAt
            ? { at: opts.departureAt, provenance: opts.departureProvenance ?? 'predicted' }
            : undefined,
        },
      ],
      sourceUpdatedAt: opts.sourceUpdatedAt,
      fetchedAt: opts.sourceUpdatedAt,
      label: 'LIVE',
      source: 'railradar',
    });

    const evalOpts = (nowIso: string, depAt: string, depProv: 'observed' | 'predicted') =>
      evaluate({
        trainA: mkSnap('12367', {
          arrivalAt: '2026-12-17T10:00:00+05:30',
          arrivalProvenance: 'observed',
          sourceUpdatedAt: nowIso,
        }),
        trainB: mkSnap('20801', {
          departureAt: depAt,
          departureProvenance: depProv,
          sourceUpdatedAt: nowIso,
        }),
        interchangeStation: 'PNBE',
        requiredTransferMinutes: 15,
        now: nowIso,
        mode: 'live',
      });

    let state = emptyAlertState();
    const emitted: Array<{ at: string; kind?: string; reason: string; textEn: string }> = [];

    // Pre-departure fresh ticks at 11:34, 11:54, 11:58 remain SAFE and emit 0 alerts
    for (const nowIso of [
      '2026-12-17T11:34:00+05:30',
      '2026-12-17T11:54:00+05:30',
      '2026-12-17T11:58:00+05:30',
    ]) {
      const ev = evalOpts(nowIso, '2026-12-17T12:00:00+05:30', 'predicted');
      expect(ev.level).toBe('SAFE');
      const d = decide({
        previousState: state,
        evaluation: ev,
        now: nowIso,
        journeyStatus: 'ACTIVE',
        journeyCreatedAt: '2026-12-17T08:00:00+05:30',
        scheduledArrivalA: '2026-12-17T10:00:00+05:30',
        scheduledDepartureB: '2026-12-17T12:00:00+05:30',
      });
      expect(d.shouldNotify).toBe(false);
      state = d.nextState;
    }

    // 12:00 observed departure -> emits ONE UNKNOWN_NOTICE with truthful non-stale text
    const depEv = evalOpts('2026-12-17T12:00:00+05:30', '2026-12-17T12:00:00+05:30', 'observed');
    expect(depEv.level).toBe('UNKNOWN');
    expect(depEv.reasons).toContain('B_DEPARTED_OUTCOME_UNKNOWN');
    const depDecision = decide({
      previousState: state,
      evaluation: depEv,
      now: '2026-12-17T12:00:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(depDecision.shouldNotify).toBe(true);
    expect(depDecision.alertKind).toBe('UNKNOWN_NOTICE');
    expect(depDecision.reason).toBe('B_DEPARTED_OUTCOME_UNKNOWN');
    const msg = buildPolicyNotificationText({
      evaluation: depEv,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: depDecision.alertKind!,
    });
    emitted.push({ at: '12:00', kind: depDecision.alertKind, reason: depDecision.reason, textEn: msg.en });
    expect(msg.en).toContain('20801 departed PNBE at 12:00 IST after 12367 arrived at 10:00 IST');
    expect(msg.en.toLowerCase()).not.toContain('stale');
    expect(msg.en.toLowerCase()).not.toContain('incomplete');
    state = depDecision.nextState;

    // Repeated tick at 12:05 and 12:35 (past 30-min cooldown) must not emit repeat UNKNOWN_NOTICE
    for (const laterIso of ['2026-12-17T12:05:00+05:30', '2026-12-17T12:35:00+05:30']) {
      const laterEv = evalOpts(laterIso, '2026-12-17T12:00:00+05:30', 'observed');
      const repeatDec = decide({
        previousState: state,
        evaluation: laterEv,
        now: laterIso,
        journeyStatus: 'ACTIVE',
        journeyCreatedAt: '2026-12-17T08:00:00+05:30',
        scheduledArrivalA: '2026-12-17T10:00:00+05:30',
        scheduledDepartureB: '2026-12-17T12:00:00+05:30',
      });
      expect(repeatDec.shouldNotify).toBe(false);
      expect(repeatDec.reason).toBe('DEPARTURE_OUTCOME_UNKNOWN_ALREADY_NOTIFIED');
      state = repeatDec.nextState;
    }

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.kind).toBe('UNKNOWN_NOTICE');

    // Genuine earlier B departure update (10:15 CRITICAL) on fresh ticks still escalates and notifies normally
    const sCrit1 = evaluate({
      trainA: mkSnap('12367', {
        arrivalAt: '2026-12-17T10:00:00+05:30',
        arrivalProvenance: 'observed',
        sourceUpdatedAt: '2026-12-17T10:05:00+05:30',
      }),
      trainB: mkSnap('20801', {
        departureAt: '2026-12-17T10:15:00+05:30',
        departureProvenance: 'predicted',
        sourceUpdatedAt: '2026-12-17T10:05:00+05:30',
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T10:06:00+05:30',
      mode: 'live',
    });
    expect(sCrit1.level).toBe('CRITICAL');
    const dCrit1 = decide({
      previousState: emptyAlertState(),
      evaluation: sCrit1,
      now: '2026-12-17T10:06:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(dCrit1.shouldNotify).toBe(true);
    expect(dCrit1.notifyLevel).toBe('CRITICAL');

    // Even after an earlier stale outage, B_DEPARTED_OUTCOME_UNKNOWN notifies once and suppresses repeats,
    // while genuine MISSED_CONFIRMED still notifies immediately.
    const outageDec = stepPolicy({
      state: { ...emptyAlertState(), confirmedLevel: 'AT_RISK', episodeId: 'ep_1', episodeSeq: 1, episodeActive: true },
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T11:30:00+05:30',
      src: '2026-12-17T10:50:00+05:30',
    });
    expect(outageDec.shouldNotify).toBe(true);

    const depAfterOutage = decide({
      previousState: outageDec.nextState,
      evaluation: depEv,
      now: '2026-12-17T12:00:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(depAfterOutage.shouldNotify).toBe(true);
    expect(depAfterOutage.reason).toBe('B_DEPARTED_OUTCOME_UNKNOWN');

    const missedConfEv = evaluate({
      trainA: mkSnap('12367', {
        arrivalAt: '2026-12-17T12:05:00+05:30',
        arrivalProvenance: 'observed',
        sourceUpdatedAt: '2026-12-17T12:06:00+05:30',
      }),
      trainB: mkSnap('20801', {
        departureAt: '2026-12-17T12:00:00+05:30',
        departureProvenance: 'observed',
        sourceUpdatedAt: '2026-12-17T12:06:00+05:30',
      }),
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      now: '2026-12-17T12:06:00+05:30',
      mode: 'live',
    });
    const missedDec = decide({
      previousState: depAfterOutage.nextState,
      evaluation: missedConfEv,
      now: '2026-12-17T12:06:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(missedDec.shouldNotify).toBe(true);
    expect(missedDec.alertKind).toBe('MISSED_CONFIRMED');

    const tgCheck = formatTelegramAlertText({
      evaluation: depEv,
      trainANumber: '12367',
      trainBNumber: '20801',
      interchangeStation: 'PNBE',
      requiredTransferMinutes: 15,
      alertKind: 'UNKNOWN_NOTICE',
      language: 'en',
    });
    expect(tgCheck).toContain('Whether you boarded cannot be verified');

    // B7.1A: verify deterministic keys, JSON persistence reload, ACK bypass/preservation, and reminder counters
    const ackedState: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '2026-12-17T11:30:00Z|2026-12-17T11:30:00Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      channelNotifiedInEpisode: true,
      reminders: 1,
      lastReminderAt: '2026-12-17T11:50:00+05:30',
    };
    const ackRecord: AckRecord = {
      journeyId: 'j_b71a',
      ackedAt: '2026-12-17T11:52:00+05:30',
      updatedAt: '2026-12-17T11:52:00+05:30',
      ackVersion: 1,
      ackedEpisodeId: 'ep_1',
      ackedLevel: 'CRITICAL',
    };

    const depWhileAcked = decide({
      previousState: ackedState,
      evaluation: depEv,
      ack: ackRecord,
      hasDeliveredAlertInEpisode: true,
      now: '2026-12-17T12:00:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(depWhileAcked.shouldNotify).toBe(true);
    expect(depWhileAcked.alertKind).toBe('UNKNOWN_NOTICE');
    expect(depWhileAcked.notificationKey).toBe('UNKNOWN:ep_1:1');
    expect(depWhileAcked.nextState.reminders).toBe(1);
    expect(depWhileAcked.nextState.departureOutcomeUnknownNotified).toBe(true);

    // Reload serialized AlertState (simulates DynamoDB/repo reload) -> repeat suppressed, reminders unchanged
    const reloadedState = JSON.parse(JSON.stringify(depWhileAcked.nextState)) as AlertState;
    const depReloadRepeat = decide({
      previousState: reloadedState,
      evaluation: evalOpts('2026-12-17T12:35:00+05:30', '2026-12-17T12:00:00+05:30', 'observed'),
      ack: ackRecord,
      hasDeliveredAlertInEpisode: true,
      now: '2026-12-17T12:35:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(depReloadRepeat.shouldNotify).toBe(false);
    expect(depReloadRepeat.reason).toBe('DEPARTURE_OUTCOME_UNKNOWN_ALREADY_NOTIFIED');
    expect(depReloadRepeat.nextState.reminders).toBe(1);

    // Subsequent MISSED_CONFIRMED still fires immediately and bypasses ACK & departureOutcomeUnknownNotified
    const missedAfterAck = decide({
      previousState: depReloadRepeat.nextState,
      evaluation: missedConfEv,
      ack: ackRecord,
      hasDeliveredAlertInEpisode: true,
      now: '2026-12-17T12:36:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: '2026-12-17T08:00:00+05:30',
      scheduledArrivalA: '2026-12-17T10:00:00+05:30',
      scheduledDepartureB: '2026-12-17T12:00:00+05:30',
    });
    expect(missedAfterAck.shouldNotify).toBe(true);
    expect(missedAfterAck.alertKind).toBe('MISSED_CONFIRMED');
    expect(missedAfterAck.notificationKey).toBe('MISSED_CONFIRMED:ep_1:MISSED');
  });

  // =========================================================================
  // B7.2 — CONFIRMED CONNECTION IMPROVEMENT TO WATCH REGRESSION TESTS
  // =========================================================================

  it('B7.2: covers AT_RISK -> WATCH -> WATCH, repeated/cached WATCH, ACK preservation, reminder preservation, multi-cycle keys, and restart persistence', () => {
    const t0 = '2026-12-17T15:00:00+05:30';
    // 1. AT_RISK -> AT_RISK confirmed warning delivered
    let state = stepPolicy({ state: emptyAlertState(), level: 'AT_RISK', now: t0, src: t0 }).nextState;
    const atRisk2 = stepPolicy({
      state,
      level: 'AT_RISK',
      now: '2026-12-17T15:02:00+05:30',
      src: '2026-12-17T15:02:00+05:30',
    });
    expect(atRisk2.shouldNotify).toBe(true);
    expect(atRisk2.alertKind).toBe('ESCALATION');
    expect(atRisk2.notifyLevel).toBe('AT_RISK');
    state = atRisk2.nextState;

    // 2. Cached WATCH and clock-only tick never confirm improvement
    const cachedWatch = stepPolicy({
      state,
      level: 'WATCH',
      now: '2026-12-17T15:03:00+05:30',
      src: '2026-12-17T15:02:00+05:30', // unchanged source
      hasDelivered: true,
    });
    expect(cachedWatch.shouldNotify).toBe(false);
    expect(cachedWatch.reason).toBe('CACHED_READ_NO_RECOVERY');

    // 3. Two fresh WATCH ticks -> emits improvement #1 even if AT_RISK was acknowledged
    const ackAtRisk: AckRecord = {
      journeyId: 'j_imp',
      ackedAt: '2026-12-17T15:02:30+05:30',
      updatedAt: '2026-12-17T15:02:30+05:30',
      ackVersion: 1,
      ackedEpisodeId: 'ep_1',
      ackedLevel: 'AT_RISK',
    };
    const w1 = stepPolicy({
      state: cachedWatch.nextState,
      level: 'WATCH',
      now: '2026-12-17T15:04:00+05:30',
      src: '2026-12-17T15:04:00+05:30',
      ack: ackAtRisk,
      hasDelivered: true,
    });
    expect(w1.shouldNotify).toBe(false);
    expect(w1.reason).toBe('AWAITING_RECOVERY_CONFIRMATION');

    const w2 = decide({
      previousState: JSON.parse(JSON.stringify(w1.nextState)) as AlertState,
      evaluation: makeEval({
        level: 'WATCH',
        now: '2026-12-17T15:06:00+05:30',
        srcA: '2026-12-17T15:06:00+05:30',
        srcB: '2026-12-17T15:06:00+05:30',
      }),
      now: '2026-12-17T15:06:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
      scheduledArrivalA: SCHED_A,
      scheduledDepartureB: SCHED_B,
      ack: ackAtRisk,
      hasDeliveredAlertInEpisode: true,
      hasDeliveredActionableAlertInEpisode: true,
    });
    expect(w2.shouldNotify).toBe(true);
    expect(w2.alertKind).toBe('RECOVERY');
    expect(w2.notifyLevel).toBe('WATCH');
    expect(w2.notificationKey).toBe('RECOVERY:ep_1:WATCH:1');
    expect(w2.reason).toBe('CONFIRMED_IMPROVEMENT_TO_WATCH');
    expect(w2.nextState.episodeActive).toBe(true);

    // 4. Subsequent steady/cached WATCH ticks never generate a second improvement message
    const steadyWatch = stepPolicy({
      state: w2.nextState,
      level: 'WATCH',
      now: '2026-12-17T15:08:00+05:30',
      src: '2026-12-17T15:08:00+05:30',
      hasDelivered: true,
    });
    expect(steadyWatch.shouldNotify).toBe(false);
    expect(steadyWatch.reason).toBe('STEADY_WATCH');

    // 5. Genuine Cycle 2: higher escalation to CRITICAL (bypasses AT_RISK ACK), REMINDER #1, then CRITICAL -> UNKNOWN -> WATCH -> WATCH -> Improvement #2!
    const crit2 = stepPolicy({
      state: steadyWatch.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:10:00+05:30',
      src: '2026-12-17T15:10:00+05:30',
      ack: ackAtRisk,
      hasDelivered: true,
    });
    expect(crit2.shouldNotify).toBe(true);
    expect(crit2.notifyLevel).toBe('CRITICAL');
    expect(crit2.notificationKey).toBe('ESCALATION:ep_1:CRITICAL:2');

    const rem1 = stepPolicy({
      state: crit2.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T15:15:00+05:30',
      src: '2026-12-17T15:10:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: '2026-12-17T15:10:00+05:30',
    });
    expect(rem1.notificationKey).toBe('REMINDER:ep_1:CRITICAL:1');
    expect(rem1.nextState.reminders).toBe(1);

    // Brief UNKNOWN outage does NOT count as recovery or break actionable eligibility
    const unkMid = stepPolicy({
      state: rem1.nextState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T15:17:00+05:30',
      src: '2026-12-17T15:10:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: '2026-12-17T15:10:00+05:30',
    });
    expect(unkMid.nextState.confirmedLevel).toBe('CRITICAL');

    const cw1 = stepPolicy({
      state: unkMid.nextState,
      level: 'WATCH',
      now: '2026-12-17T15:19:00+05:30',
      src: '2026-12-17T15:19:00+05:30',
      hasDelivered: true,
      criticalDeliveredAt: '2026-12-17T15:10:00+05:30',
    });
    expect(cw1.shouldNotify).toBe(false);

    const cw2 = decide({
      previousState: cw1.nextState,
      evaluation: makeEval({
        level: 'WATCH',
        now: '2026-12-17T15:21:00+05:30',
        srcA: '2026-12-17T15:21:00+05:30',
        srcB: '2026-12-17T15:21:00+05:30',
      }),
      now: '2026-12-17T15:21:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
      scheduledArrivalA: SCHED_A,
      scheduledDepartureB: SCHED_B,
      hasDeliveredAlertInEpisode: true,
      hasDeliveredActionableAlertInEpisode: true,
      criticalDeliveredAt: '2026-12-17T15:10:00+05:30',
    });
    expect(cw2.shouldNotify).toBe(true);
    expect(cw2.alertKind).toBe('RECOVERY');
    expect(cw2.notifyLevel).toBe('WATCH');
    expect(cw2.notificationKey).toBe('RECOVERY:ep_1:WATCH:2');
    expect(cw2.nextState.reminders).toBe(1); // Reminder counter preserved!
    expect(cw2.nextState.episodeActive).toBe(true);

    // 6. Existing SAFE recovery after WATCH improvement still emits RECOVERY:ep_1:SAFE & closes ep_1
    const safe1 = stepPolicy({
      state: cw2.nextState,
      level: 'SAFE',
      now: '2026-12-17T15:23:00+05:30',
      src: '2026-12-17T15:23:00+05:30',
      hasDelivered: true,
    });
    const safe2 = stepPolicy({
      state: safe1.nextState,
      level: 'SAFE',
      now: '2026-12-17T15:25:00+05:30',
      src: '2026-12-17T15:25:00+05:30',
      hasDelivered: true,
    });
    expect(safe2.shouldNotify).toBe(true);
    expect(safe2.alertKind).toBe('RECOVERY');
    expect(safe2.notifyLevel).toBe('SAFE');
    expect(safe2.notificationKey).toBe('RECOVERY:ep_1:SAFE');
    expect(safe2.nextState.episodeActive).toBe(false);
    expect(safe2.nextState.reminders).toBe(0);
  });

  it('B7.2: blocks improvement when no CRITICAL/AT_RISK warning was delivered (incl. WATCH-only legacy state, failed delivery, or ACK-silenced cycle) and yields to MISSED_CONFIRMED', () => {
    // 1. Legacy AlertState with ONLY WATCH notified never emits WATCH improvement after unnotified AT_RISK ACK
    const legacyWatchOnly: AlertState = {
      confirmedLevel: 'AT_RISK',
      pendingCount: 0,
      lastFreshKey: '2026-12-17T10:30:00.000Z|2026-12-17T10:30:00.000Z',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 2,
      lastNotifiedLevel: 'WATCH',
      channelNotifiedInEpisode: true,
      reminders: 0,
    };
    const leg1 = stepPolicy({
      state: legacyWatchOnly,
      level: 'WATCH',
      now: '2026-12-17T16:05:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
      hasDelivered: true,
    });
    const leg2 = stepPolicy({
      state: leg1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:07:00+05:30',
      hasDelivered: true,
    });
    expect(leg2.shouldNotify).toBe(false);
    expect(leg2.reason).toBe('CONFIRMED_IMPROVEMENT_TO_WATCH_NO_ELIGIBLE_WARNING');
    expect(leg2.nextState.confirmedLevel).toBe('WATCH');

    // 2. Legacy AlertState with CRITICAL notified (`lastNotifiedLevel: 'CRITICAL'`) emits once, never twice
    const legacyCrit: AlertState = {
      ...legacyWatchOnly,
      confirmedLevel: 'CRITICAL',
      lastNotifiedLevel: 'CRITICAL',
    };
    const lc1 = stepPolicy({
      state: legacyCrit,
      level: 'WATCH',
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
      hasDelivered: true,
    });
    const lc2 = stepPolicy({
      state: lc1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:12:00+05:30',
      src: '2026-12-17T16:12:00+05:30',
      hasDelivered: true,
    });
    expect(lc2.shouldNotify).toBe(true);
    expect(lc2.notificationKey).toBe('RECOVERY:ep_1:WATCH:1');

    // 3. Re-escalation silenced by ACK -> step back down to WATCH must NOT emit Cycle 2 improvement
    const critAck: AckRecord = {
      journeyId: 'j_leg',
      ackedAt: '2026-12-17T16:13:00+05:30',
      updatedAt: '2026-12-17T16:13:00+05:30',
      ackVersion: 1,
      ackedEpisodeId: 'ep_1',
      ackedLevel: 'CRITICAL',
    };
    const ackedCrit = stepPolicy({
      state: lc2.nextState,
      level: 'CRITICAL',
      now: '2026-12-17T16:14:00+05:30',
      src: '2026-12-17T16:14:00+05:30',
      ack: critAck,
      hasDelivered: true,
    });
    expect(ackedCrit.shouldNotify).toBe(false);
    expect(ackedCrit.reason).toBe('CRITICAL_SUPPRESSED_BY_ACK');

    const backToWatch1 = stepPolicy({
      state: ackedCrit.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:16:00+05:30',
      src: '2026-12-17T16:16:00+05:30',
      ack: critAck,
      hasDelivered: true,
    });
    const backToWatch2 = stepPolicy({
      state: backToWatch1.nextState,
      level: 'WATCH',
      now: '2026-12-17T16:18:00+05:30',
      src: '2026-12-17T16:18:00+05:30',
      ack: critAck,
      hasDelivered: true,
    });
    expect(backToWatch2.shouldNotify).toBe(false);
    expect(backToWatch2.reason).toBe('CONFIRMED_IMPROVEMENT_TO_WATCH_NO_ELIGIBLE_WARNING');

    // 4. Undelivered original warning (`hasDeliveredActionableAlertInEpisode: false`) blocks improvement
    const undeliveredCrit = stepPolicy({
      state: emptyAlertState(),
      level: 'CRITICAL',
      now: '2026-12-17T16:20:00+05:30',
      src: '2026-12-17T16:20:00+05:30',
    });
    const u1 = decide({
      previousState: undeliveredCrit.nextState,
      evaluation: makeEval({ level: 'WATCH', now: '2026-12-17T16:22:00+05:30', srcA: '2026-12-17T16:22:00+05:30', srcB: '2026-12-17T16:22:00+05:30' }),
      now: '2026-12-17T16:22:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
      scheduledArrivalA: SCHED_A,
      scheduledDepartureB: SCHED_B,
      hasDeliveredActionableAlertInEpisode: false,
    });
    const u2 = decide({
      previousState: u1.nextState,
      evaluation: makeEval({ level: 'WATCH', now: '2026-12-17T16:24:00+05:30', srcA: '2026-12-17T16:24:00+05:30', srcB: '2026-12-17T16:24:00+05:30' }),
      now: '2026-12-17T16:24:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
      scheduledArrivalA: SCHED_A,
      scheduledDepartureB: SCHED_B,
      hasDeliveredActionableAlertInEpisode: false,
    });
    expect(u2.shouldNotify).toBe(false);
    expect(u2.reason).toBe('CONFIRMED_IMPROVEMENT_TO_WATCH_NO_ELIGIBLE_WARNING');

    // 5. Confirmed MISSED always overrides recovery/improvement immediately
    const missedAfterImp = stepPolicy({
      state: lc2.nextState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T17:40:00+05:30',
      src: '2026-12-17T17:40:00+05:30',
      ack: critAck,
    });
    expect(missedAfterImp.shouldNotify).toBe(true);
    expect(missedAfterImp.alertKind).toBe('MISSED_CONFIRMED');
  });

  it('B7.5: requires fresh non-stale updates to emit MISSED_ESTIMATED and blocks cached, out-of-order, clock-only, and stale reads', () => {
    const baseState: AlertState = {
      confirmedLevel: 'CRITICAL',
      pendingCount: 0,
      lastFreshKey: '2026-12-17T16:05:00+05:30|2026-12-17T16:05:00+05:30',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 1,
      reminders: 1,
      lastSourceUpdatedAtA: '2026-12-17T10:35:00.000Z', // 16:05 IST
      lastSourceUpdatedAtB: '2026-12-17T10:35:00.000Z',
    };

    // 1. Cached / identical source timestamps
    const cachedEst = stepPolicy({
      state: baseState,
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      now: '2026-12-17T16:07:00+05:30',
      src: '2026-12-17T16:05:00+05:30',
    });
    expect(cachedEst.shouldNotify).toBe(false);
    expect(cachedEst.isFreshUpdate).toBe(false);
    expect(cachedEst.reason).toBe('CACHED_READ_NO_ESTIMATED_MISS');
    expect(cachedEst.nextState.confirmedLevel).toBe('CRITICAL');
    expect(cachedEst.nextState.reminders).toBe(1);
    expect(cachedEst.nextState.escalationSeq).toBe(1);
    expect(cachedEst.nextState.missedEstimatedNotifiedInEpisode).toBeUndefined();

    // 2. Out-of-order (one leg advances, other regresses)
    const mixedRegression = decide({
      previousState: baseState,
      evaluation: makeEval({
        level: 'MISSED',
        missedCertainty: 'ESTIMATED',
        now: '2026-12-17T16:08:00+05:30',
        srcA: '2026-12-17T16:06:00+05:30',
        srcB: '2026-12-17T16:03:00+05:30',
      }),
      now: '2026-12-17T16:08:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
    });
    expect(mixedRegression.shouldNotify).toBe(false);
    expect(mixedRegression.isFreshUpdate).toBe(false);
    expect(mixedRegression.reason).toBe('CACHED_READ_NO_ESTIMATED_MISS');
    expect(mixedRegression.nextState.confirmedLevel).toBe('CRITICAL');

    // 3. Clock-only (no sourceUpdatedAt) & stale=true
    const clockOnly = decide({
      previousState: baseState,
      evaluation: {
        level: 'MISSED',
        missedCertainty: 'ESTIMATED',
        reasons: [],
        dataLabel: 'SIMULATED',
        evaluatedAt: '2026-12-17T16:09:00+05:30',
        stale: false,
      },
      now: '2026-12-17T16:09:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
    });
    expect(clockOnly.shouldNotify).toBe(false);
    expect(clockOnly.reason).toBe('CACHED_READ_NO_ESTIMATED_MISS');

    const staleEst = stepPolicy({
      state: baseState,
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      stale: true,
      now: '2026-12-17T16:10:00+05:30',
      src: '2026-12-17T16:10:00+05:30',
    });
    expect(staleEst.shouldNotify).toBe(false);
    expect(staleEst.reason).toBe('CACHED_READ_NO_ESTIMATED_MISS');

    // 4. Genuine fresh observation triggers MISSED_ESTIMATED immediately
    const freshEst = stepPolicy({
      state: baseState,
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      now: '2026-12-17T16:11:00+05:30',
      src: '2026-12-17T16:11:00+05:30',
    });
    expect(freshEst.shouldNotify).toBe(true);
    expect(freshEst.isFreshUpdate).toBe(true);
    expect(freshEst.alertKind).toBe('MISSED_ESTIMATED');
    expect(freshEst.notificationKey).toBe('MISSED_ESTIMATED:ep_1:MISSED');
  });

  it('B7.5: blocks cached/out-of-order ESTIMATED_MISSED_CLEARED and preserves episode, reminders, escalationSeq, UNKNOWN gate, ACK, and MISSED_CONFIRMED', () => {
    const estState: AlertState = {
      confirmedLevel: 'MISSED',
      pendingCount: 0,
      lastFreshKey: '2026-12-17T16:11:00+05:30|2026-12-17T16:11:00+05:30',
      episodeId: 'ep_1',
      episodeSeq: 1,
      episodeActive: true,
      escalationSeq: 2,
      missedEstimatedNotifiedInEpisode: true,
      reminders: 1,
      lastReminderAt: '2026-12-17T16:10:00+05:30',
      lastSourceUpdatedAtA: '2026-12-17T10:41:00.000Z', // 16:11 IST
      lastSourceUpdatedAtB: '2026-12-17T10:41:00.000Z',
    };

    // 1. Cached SAFE read must NOT clear estimated miss or close episode or reset reminders
    const cachedClear = stepPolicy({
      state: estState,
      level: 'SAFE',
      now: '2026-12-17T16:13:00+05:30',
      src: '2026-12-17T16:11:00+05:30',
    });
    expect(cachedClear.shouldNotify).toBe(false);
    expect(cachedClear.isFreshUpdate).toBe(false);
    expect(cachedClear.reason).toBe('CACHED_READ_NO_CLEARANCE');
    expect(cachedClear.nextState.confirmedLevel).toBe('MISSED');
    expect(cachedClear.nextState.missedEstimatedNotifiedInEpisode).toBe(true);
    expect(cachedClear.nextState.episodeActive).toBe(true);
    expect(cachedClear.nextState.reminders).toBe(1);
    expect(cachedClear.nextState.escalationSeq).toBe(2);

    // 2. Out-of-order leg B regression must NOT clear estimated miss
    const oooClear = decide({
      previousState: estState,
      evaluation: makeEval({
        level: 'AT_RISK',
        now: '2026-12-17T16:14:00+05:30',
        srcA: '2026-12-17T16:12:00+05:30',
        srcB: '2026-12-17T16:08:00+05:30',
      }),
      now: '2026-12-17T16:14:00+05:30',
      journeyStatus: 'ACTIVE',
      journeyCreatedAt: CREATED_AT,
    });
    expect(oooClear.shouldNotify).toBe(false);
    expect(oooClear.reason).toBe('CACHED_READ_NO_CLEARANCE');
    expect(oooClear.nextState.confirmedLevel).toBe('MISSED');
    expect(oooClear.nextState.missedEstimatedNotifiedInEpisode).toBe(true);

    // 3. UNKNOWN outage between estimated miss and recovery preserves unknownNoticeActive on subsequent stale/cached clear attempt
    const unk = stepPolicy({
      state: estState,
      level: 'UNKNOWN',
      stale: true,
      now: '2026-12-17T16:16:00+05:30',
      src: '2026-12-17T16:11:00+05:30',
    });
    expect(unk.alertKind).toBe('UNKNOWN_NOTICE');
    expect(unk.nextState.unknownNoticeActive).toBe(true);
    expect(unk.nextState.missedEstimatedNotifiedInEpisode).toBe(true);

    const cachedAfterUnk = stepPolicy({
      state: unk.nextState,
      level: 'SAFE',
      now: '2026-12-17T16:18:00+05:30',
      src: '2026-12-17T16:11:00+05:30',
    });
    expect(cachedAfterUnk.shouldNotify).toBe(false);
    expect(cachedAfterUnk.reason).toBe('CACHED_READ_NO_CLEARANCE');
    expect(cachedAfterUnk.nextState.unknownNoticeActive).toBe(true);
    expect(cachedAfterUnk.nextState.missedEstimatedNotifiedInEpisode).toBe(true);
    expect(cachedAfterUnk.nextState.episodeActive).toBe(true);

    // 4. Genuine fresh AT_RISK clearance preserves active episode & reminder counter
    const freshPartialClear = stepPolicy({
      state: cachedAfterUnk.nextState,
      level: 'AT_RISK',
      now: '2026-12-17T16:20:00+05:30',
      src: '2026-12-17T16:20:00+05:30',
    });
    expect(freshPartialClear.shouldNotify).toBe(true);
    expect(freshPartialClear.alertKind).toBe('ESTIMATED_MISSED_CLEARED');
    expect(freshPartialClear.notifyLevel).toBe('AT_RISK');
    expect(freshPartialClear.nextState.episodeActive).toBe(true);
    expect(freshPartialClear.nextState.reminders).toBe(1);
    expect(freshPartialClear.nextState.missedEstimatedNotifiedInEpisode).toBe(false);

    // 5. ACK on CRITICAL suppresses fresh MISSED_ESTIMATED, whereas MISSED_CONFIRMED still overrides ACK
    const critAck: AckRecord = {
      journeyId: 'j1',
      ackedLevel: 'MISSED',
      ackedEpisodeId: 'ep_1',
      ackedAt: '2026-12-17T16:10:00+05:30',
      ackVersion: 1,
      updatedAt: '2026-12-17T16:10:00+05:30',
    };
    const ackedEst = stepPolicy({
      state: { ...estState, missedEstimatedNotifiedInEpisode: false, confirmedLevel: 'CRITICAL' },
      level: 'MISSED',
      missedCertainty: 'ESTIMATED',
      now: '2026-12-17T16:22:00+05:30',
      src: '2026-12-17T16:22:00+05:30',
      ack: critAck,
    });
    expect(ackedEst.shouldNotify).toBe(false);
    expect(ackedEst.reason).toBe('ESTIMATED_MISSED_SUPPRESSED_BY_ACK');

    const confirmedPriority = stepPolicy({
      state: ackedEst.nextState,
      level: 'MISSED',
      missedCertainty: 'CONFIRMED',
      now: '2026-12-17T16:22:00+05:30',
      src: '2026-12-17T16:22:00+05:30',
      ack: critAck,
    });
    expect(confirmedPriority.shouldNotify).toBe(true);
    expect(confirmedPriority.alertKind).toBe('MISSED_CONFIRMED');
    expect(confirmedPriority.closeStatus).toBe('RESOLVED_MISSED_CONFIRMED');
  });
});
