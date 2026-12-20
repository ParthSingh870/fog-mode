import { decide } from '../../../shared/engine/policy';
import type { AckRecord, AlertKind, AlertState, JourneyStatus, RiskLevel } from '../../../shared/types';
import type { AssessmentFrame } from './engine';

export interface Notice {
  at: string;
  level: RiskLevel;
  kind: AlertKind;
  key?: string;
  episode?: string;
}

interface Options {
  ack?: AckRecord;
  // Replay interactions occur after the selected frame, not before its decision.
  acknowledgeAfter?: readonly string[];
  onNotice?: (notice: Notice, reminderNumber?: number) => void;
  receipt?: 'instant' | 'none';
}

/** One isolated journey. No worker, outbox or transport is invoked. */
export function policyTrace(frames: AssessmentFrame[], options: Options = {}) {
  let previousState: AlertState = {
    confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: '', reminders: 0,
  };
  let status: JourneyStatus = 'ACTIVE';
  const events: Notice[] = [];
  const keys = new Set<string>();
  const ticks = new Set<number>();
  const trace = [];
  let passengerAck: AckRecord | undefined;
  for (const { at, fogMode: evaluation } of frames) {
    const now = Date.parse(at);
    if (ticks.has(now)) continue;
    ticks.add(now);
    if (status !== 'ACTIVE') break;
    const sent = options.receipt !== 'none' && previousState.episodeActive
      ? events.filter(e => e.episode === previousState.episodeId) : [];
    const lastWatchImp = sent.filter(e => e.kind === 'RECOVERY' && e.level === 'WATCH').at(-1);
    const sentInCycle = lastWatchImp ? sent.slice(sent.lastIndexOf(lastWatchImp) + 1) : sent;
    const ack = passengerAck ?? (options.ack && Date.parse(options.ack.ackedAt) <= now ? options.ack : null);
    const decision = decide({
      previousState, evaluation, now: at, journeyCreatedAt: frames[0]!.at, journeyStatus: status,
      sourceUpdatedAtA: evaluation.sourceUpdatedAtA, sourceUpdatedAtB: evaluation.sourceUpdatedAtB,
      scheduledArrivalA: evaluation.scheduledArrivalA, scheduledDepartureB: evaluation.scheduledDepartureB,
      expectedDepartureB: evaluation.etdB?.at, interchangeTargetIso: evaluation.etaA?.at ?? evaluation.scheduledArrivalA,
      ack, hasDeliveredAlertInEpisode: sent.some(e => e.kind !== 'UNKNOWN_NOTICE'),
      hasDeliveredActionableAlertInEpisode: sentInCycle.some(e =>
        (e.kind === 'ESCALATION' || e.kind === 'REMINDER') && (e.level === 'CRITICAL' || e.level === 'AT_RISK')),
      criticalDeliveredAt: sent.find(e => e.kind === 'ESCALATION' && e.level === 'CRITICAL')?.at,
    });
    previousState = decision.nextState;
    status = decision.closeStatus ?? status;
    const { notificationKey: key, notifyLevel: level, alertKind: kind, episodeKey: episode } = decision;
    const duplicate = !!key && keys.has(key);
    if (decision.shouldNotify && key && level && kind && episode && !duplicate) {
      keys.add(key);
      const notice = { at, level, kind, key, episode };
      events.push(notice);
      options.onNotice?.(notice, decision.reminderNumber);
      if (options.acknowledgeAfter?.includes(at) && eligible(notice)) {
        passengerAck = {
          journeyId: 'simulated-replay', ackedAt: at, updatedAt: at,
          ackedEpisodeId: episode, ackedLevel: level, ackedNotificationKey: key,
          ackVersion: (passengerAck?.ackVersion ?? 0) + 1,
        };
      }
    }
    trace.push({
      at, risk: evaluation.level, fresh: decision.isFreshUpdate, confirmed: previousState.confirmedLevel,
      reason: decision.reason, shouldNotify: decision.shouldNotify, key, duplicate, status,
    });
  }
  return { events, trace };
}

export function eligible(event: Notice) {
  return ['ESCALATION', 'REMINDER', 'MISSED_ESTIMATED'].includes(event.kind);
}
