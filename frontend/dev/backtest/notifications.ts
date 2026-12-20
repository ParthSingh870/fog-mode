import { policyTrace, type Notice } from '../../src/replay/policyTrace';
export { policyTrace, type Notice };
import type { RiskLevel } from '../../../shared/types';
import type { AssessmentFrame } from '../../src/replay/engine';

export const warningLevels: RiskLevel[] = ['AT_RISK', 'CRITICAL', 'MISSED'];
export const strategies = ['naive', 'marginOnly', 'fixedBuffer10', 'fogMode', 'policy'] as const;
export type Strategy = typeof strategies[number];
export type Check = { at: string } & Record<Exclude<Strategy, 'policy'>, RiskLevel>;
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

export function compareDecisions(frames: AssessmentFrame[], checks: Check[]) {
  const { trace, events } = policyTrace(frames);
  return {
    policyTrace: trace,
    decisions: {
      naive: immediate(checks, 'naive'),
      marginOnly: immediate(checks, 'marginOnly'),
      fixedBuffer10: immediate(checks, 'fixedBuffer10'),
      fogMode: immediate(checks, 'fogMode'),
      policy: events,
    },
  };
}
