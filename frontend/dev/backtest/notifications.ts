import { decide } from '../../../shared/engine/policy';
import type { AckRecord, AlertKind, AlertState, JourneyStatus, RiskLevel } from '../../../shared/types';
import type { AssessmentFrame } from '../../src/replay/engine';

export const warningLevels: RiskLevel[] = ['AT_RISK', 'CRITICAL', 'MISSED'];
export const strategies = ['naive', 'marginOnly', 'fogMode', 'policy'] as const;
export type Strategy = typeof strategies[number];
export type Check = { at: string } & Record<Exclude<Strategy, 'policy'>, RiskLevel>;
export interface Notice {
  at: string;
  level: RiskLevel;
  kind: AlertKind;
  key?: string;
  episode?: string;
}

export function category(event: Notice) {
  if (event.kind === 'RECOVERY' || event.kind === 'ESTIMATED_MISSED_CLEARED') return 'recovery';
  if (event.kind === 'UNKNOWN_NOTICE') return 'unknown';
  return event.level === 'WATCH' ? 'watch' : 'actionable';
}

// Comparator only: one decision on warning entry or increased severity, not per poll.
export function immediate(checks: Check[], method: Exclude<Strategy, 'policy'>): Notice[] {
  const events: Notice[] = [];
  let prior = -1;
  let open = false;
  for (const check of checks) {
    const level = check[method];
    if (level === 'UNKNOWN') continue;
    const rank = warningLevels.indexOf(level);
    if (rank > prior) {
      events.push({ at: check.at, level, kind: 'ESCALATION' });
      open = true;
    } else if (level === 'SAFE' && open) {
      events.push({ at: check.at, level, kind: 'RECOVERY' });
      open = false;
    }
    prior = rank;
  }
  return events;
}

interface Options {
  ack?: AckRecord;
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
  for (const { at, fogMode: evaluation } of frames) {
    const now = Date.parse(at);
    if (ticks.has(now)) continue;
    ticks.add(now);
    if (status !== 'ACTIVE') break;
    const sent = options.receipt !== 'none' && previousState.episodeActive
      ? events.filter(e => e.episode === previousState.episodeId) : [];
    const ack = options.ack && Date.parse(options.ack.ackedAt) <= now ? options.ack : null;
    const decision = decide({
      previousState, evaluation, now: at, journeyCreatedAt: frames[0]!.at, journeyStatus: status,
      sourceUpdatedAtA: evaluation.sourceUpdatedAtA, sourceUpdatedAtB: evaluation.sourceUpdatedAtB,
      scheduledArrivalA: evaluation.scheduledArrivalA, scheduledDepartureB: evaluation.scheduledDepartureB,
      expectedDepartureB: evaluation.etdB?.at, interchangeTargetIso: evaluation.etaA?.at ?? evaluation.scheduledArrivalA,
      ack, hasDeliveredAlertInEpisode: sent.some(e => e.kind !== 'UNKNOWN_NOTICE'),
      criticalDeliveredAt: sent.find(e => e.kind === 'ESCALATION' && e.level === 'CRITICAL')?.at,
    });
    previousState = decision.nextState;
    status = decision.closeStatus ?? status;
    const { notificationKey: key, notifyLevel: level, alertKind: kind, episodeKey: episode } = decision;
    const duplicate = !!key && keys.has(key);
    if (decision.shouldNotify && key && level && kind && episode && !duplicate) {
      keys.add(key);
      events.push({ at, level, kind, key, episode });
    }
    trace.push({
      at, risk: evaluation.level, fresh: decision.isFreshUpdate, confirmed: previousState.confirmedLevel,
      reason: decision.reason, shouldNotify: decision.shouldNotify, key, duplicate, status,
    });
  }
  return { events, trace };
}

export function compareDecisions(frames: AssessmentFrame[], checks: Check[]) {
  const { trace, events } = policyTrace(frames);
  return {
    policyTrace: trace,
    decisions: {
      naive: immediate(checks, 'naive'), marginOnly: immediate(checks, 'marginOnly'),
      fogMode: immediate(checks, 'fogMode'), policy: events,
    },
  };
}
