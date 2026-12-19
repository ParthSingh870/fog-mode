import { decide, type DecideInput } from '../../../shared/engine/policy';
import { POLICY_CONFIG } from '../../../shared/engine/policyConfig';
import { computeAdaptivePolling } from '../../../shared/engine/polling';
import type { AckRecord, AlertState } from '../../../shared/types';
import { actionWindow } from '../../src/ActionWindow';
import type { AssessmentFrame } from '../../src/replay/engine';
import type { Notice } from './notifications';

export interface Variant {
  urgency?: 'before' | 'full-transfer';
  spaceReminders?: boolean;
}

const minute = 60_000;

// A scheduled poll is an opportunity, NOT evidence of a future fresh observation.
function closingWindow(frame: AssessmentFrame, scope: Variant['urgency']) {
  const { at, fogMode: ev, requiredTransferMinutes: required } = frame;
  if (!scope || ev.level !== 'AT_RISK' || ev.etdB?.provenance !== 'predicted') return false;
  const w = actionWindow(ev, required);
  let latest: number;
  if (w.phase === 'before' && ev.etaA?.provenance === 'predicted') {
    latest = w.latest!;
  } else if (w.phase === 'arrived' && scope === 'full-transfer') {
    // Sensitivity assumption only: progress is unknown, not measured as zero.
    latest = w.departure - (required + w.buffer) * minute;
  } else return false;
  const poll = computeAdaptivePolling({ nowIso: at, riskLevel: ev.level, journeyStatus: 'ACTIVE' });
  return poll.intervalMinutes !== null && w.now <= latest && latest <= w.now + poll.intervalMinutes * minute;
}

// Counterfactual runner, not imported by the app. Same instant simulated receipt model as
// policyTrace. Only the selected decision commits state; a probe never counts as a fresh tick.
export function trial(frames: AssessmentFrame[], variant: Variant, ack?: AckRecord, receipt = true) {
  let state: AlertState = { confirmedLevel: 'UNKNOWN', pendingCount: 0, lastFreshKey: '', reminders: 0 };
  const events: Notice[] = [];
  const trace = [];
  const seen = new Set<number>();
  for (const frame of frames) {
    if (frame.label !== 'SIMULATED') throw new Error('Only simulated trials are supported');
    const { at, fogMode: ev } = frame;
    const now = Date.parse(at);
    if (seen.has(now)) continue;
    seen.add(now);
    const sent = receipt && state.episodeActive ? events.filter(e => e.episode === state.episodeId) : [];
    const lastWatchImp = sent.filter(e => e.kind === 'RECOVERY' && e.level === 'WATCH').at(-1);
    const sentInCycle = lastWatchImp ? sent.slice(sent.lastIndexOf(lastWatchImp) + 1) : sent;
    const criticalDeliveredAt = sent.find(e => e.kind === 'ESCALATION' && e.level === 'CRITICAL')?.at;
    const input: DecideInput = {
      previousState: state, evaluation: ev, now: at, journeyCreatedAt: frames[0]!.at,
      journeyStatus: 'ACTIVE', scheduledArrivalA: ev.scheduledArrivalA,
      interchangeTargetIso: ev.etaA?.at ?? ev.scheduledArrivalA,
      ack: ack && Date.parse(ack.ackedAt) <= now ? ack : null,
      hasDeliveredAlertInEpisode: sent.some(e => e.kind !== 'UNKNOWN_NOTICE'),
      hasDeliveredActionableAlertInEpisode: sentInCycle.some(e =>
        (e.kind === 'ESCALATION' || e.kind === 'REMINDER') && (e.level === 'CRITICAL' || e.level === 'AT_RISK')),
      criticalDeliveredAt,
    };
    const standard = decide(input);
    let decision = standard;
    let change: 'urgent' | 'deferred' | undefined;
    if (standard.isFreshUpdate && standard.nextState.pendingAtRiskCount === 1 &&
        closingWindow(frame, variant.urgency)) {
      decision = decide({ ...input, config: { atRiskConfirmationsRequired: 1 } });
      change = 'urgent';
    } else if (variant.spaceReminders && standard.reminderNumber === 2 &&
               state.lastReminderAt && criticalDeliveredAt) {
      const { firstCriticalReminderMinutes: first, secondCriticalReminderMinutes: second } = POLICY_CONFIG;
      const earliest = (Date.parse(state.lastReminderAt) - Date.parse(criticalDeliveredAt)) / minute + (second - first);
      if (earliest > second) {
        decision = decide({ ...input, config: { secondCriticalReminderMinutes: earliest } });
        if (!decision.shouldNotify) change = 'deferred';
      }
    }
    state = decision.nextState;
    const { notificationKey: key, notifyLevel: level, alertKind: kind, episodeKey: episode } = decision;
    if (decision.shouldNotify && key && level && kind && episode && !events.some(e => e.key === key))
      events.push({ at, level, kind, key, episode });
    // The shared reason string for AT_RISK hardcodes "TWO"; do not report it for the override.
    trace.push({ at, fresh: decision.isFreshUpdate, risk: ev.level, confirmed: state.confirmedLevel,
      change, reason: change === 'urgent' && decision.shouldNotify ? 'EXPERIMENT_ONE_FRESH' : decision.reason,
      close: decision.closeStatus });
    if (decision.closeStatus) break;
  }
  return { events, trace };
}
